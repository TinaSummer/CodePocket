/**
 * ZCode live control via the official web-remote relay (ws2).
 *
 * Verified protocol (captured + replayed against ZCode 3.18.2):
 *   1. JWT: ~/.zcode/v2/credentials.json['zcodejwttoken'] (enc:v2, AES-256-GCM
 *      with key from macOS Keychain "ZCode Credential Encryption"), or
 *      CODEPOCKET_ZCODE_JWT env, or ~/.codepocket/zcode-jwt.txt cache.
 *   2. POST https://zcode.z.ai/api/v1/remote/token {role:"terminal"} → one-time token
 *   3. wss://zcode.z.ai/api/v1/remote/ws2?token=…&mid=… → auth_init → auth_ack (matched)
 *   4. bootstrap-request → workspaces; workspace-bridge-open → bridge
 *   5. RPC frames (binary, see zcodeRpc.js) with relay-level seq + rpc-frame-ack
 *   6. send: zcode-agent.sendConversationCommandV4 (envelope with type sendText)
 *      — the same call with type "stop" ends the answer that is running
 *        (read off ZCode 4.x's own client; its client may name the execution
 *        to stop, and sends {} when it has none); with type "sendQueuedNow"
 *        delivers one waiting message, and with "setAutoDrain" resumes a queue
 *        that a stop put on hold (both read off ZCode's own client as well;
 *        both name the session's current revision in the envelope — see
 *        queueCommand)
 *   7. attachments: zcode-agent.attachmentBeginV4 → attachmentChunkV4 × N →
 *      attachmentCommitV4 hands back a `ref`; sendText's payload.attachments
 *      lists {ref, fileName, mime, bytes} (read off ZCode 4.2.0's own remote client)
 *
 * Note: the relay allows ONE terminal per device — connecting kicks the
 * user's phone/browser remote session (and vice versa).
 *
 * Two rules the desktop enforces, learned the hard way (ZCode 4.2.0):
 *   - a session is only addressable through the workspace it lives in: every
 *     other workspace gets `project.session-lineage-invalid`, so the bridge,
 *     the task view and each RPC carry the session's own folder;
 *   - a frame's crc32 must be 8 hex digits — unpadded, one frame in sixteen
 *     is an invalid payload and the desktop drops the whole bridge.
 */
const { execSync } = require('child_process')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { WebSocket } = require('ws')
const rpc = require('./zcodeRpc')
const zcodeStore = require('./zcodeStore')

const ZCODE_HOME = path.join(os.homedir(), '.zcode')
const V2 = path.join(ZCODE_HOME, 'v2')
const RELAY_ORIGIN = 'https://zcode.z.ai'
const KEYCHAIN_SERVICE = 'ZCode Credential Encryption'

const LIVE_CAPS = {
  send: true, stop: true, resume: true, approve: false, question: false,
  attachments: true, permissionMode: false, queue: false, compact: false,
  share: true, spawn: false,
  // A message sent while the session answers chooses how it is taken (queue /
  // startNow / guide), and the queue can be acted on from the phone
  sendNow: true,
}

// How the desktop takes a message that arrives while an answer is running — ZCode's own
// follow-up choices: it waits for the answer (queue), cuts the answer short and goes
// now (startNow), or steers the answer (guide). Unset leaves it to the desktop, which
// queues what a remote client sends.
const DELIVERIES = ['queue', 'startNow', 'guide']

// What the desktop answers when it took a command; anything else says why not.
const TAKEN = ['accepted', 'duplicate', 'noop']

// Attachment upload, the way ZCode's own remote client does it (protocol
// limits: attachmentMaxBytes, chunks sized to stay inside a 1 MiB frame).
const ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024
const ATTACHMENT_CHUNK_BYTES = 384 * 1024
const ATTACHMENT_TTL_MS = 24 * 60 * 60_000   // the desktop drops an upload that no message refers to after this
/** What the upload route returns as attachment.path; a send resolves it back to the staged ref. */
const UPLOAD_PATH_PREFIX = 'zcode-upload:'

// ── workspace choice ──
//
// bootstrap lists every workspace the desktop has open, in its own order:
// project folders plus the private ones it makes for chats started without a
// project (~/.zcode/workspace/…). The list order says nothing about which one
// a session belongs to, so nothing is ever sent to "the first workspace".

/** The desktop's private chat folders (workspacePurpose "conversation"). */
function isPrivateWorkspace(w) {
  return w.workspacePurpose === 'conversation' ||
    String(w.workspacePath || '').startsWith(path.join(ZCODE_HOME, 'workspace') + path.sep)
}
function workspaceKey(w) { return w.workspaceIdentity || w.workspacePath }
function sameDir(a, b) {
  try { return !!a && !!b && path.resolve(a) === path.resolve(b) } catch { return false }
}
function addressable(w) {
  return !!w && typeof w.workspacePath === 'string' && (w.kind !== 'remote' || (w.workspaceIdentity && w.remoteSessionId))
}

/** The listed workspace a session lives in; null when the desktop does not have that folder open. */
function findWorkspace(list, directory) {
  return directory ? list.find(w => addressable(w) && sameDir(w.workspacePath, directory)) || null : null
}

/**
 * Workspace for something not tied to a session yet (a new conversation):
 * the folder the desktop was last in when it is open, else the first project
 * folder, else the first one listed.
 */
function defaultWorkspace(list, preferred) {
  const usable = list.filter(addressable)
  return findWorkspace(usable, preferred) || usable.find(w => !isPrivateWorkspace(w)) || usable[0] || null
}

/** The folder the desktop was last working in (setting.json lastActiveWorkspace), or ''. */
function lastActiveWorkspace() {
  try {
    const setting = JSON.parse(fs.readFileSync(path.join(V2, 'setting.json'), 'utf8'))
    return (setting.lastActiveWorkspace && setting.lastActiveWorkspace.workspacePath) || ''
  } catch { return '' }
}

// ── credentials ──

function readDeviceConfig() {
  try {
    const setting = JSON.parse(fs.readFileSync(path.join(V2, 'setting.json'), 'utf8'))
    const dev = setting.webRemoteControlRelayV2Device || {}
    let mid = ''
    try {
      const tele = JSON.parse(fs.readFileSync(path.join(V2, 'telemetry-state.json'), 'utf8'))
      mid = tele.deviceMid || ''
    } catch {}
    if (!dev.deviceSid || !mid) return null
    return { sid: dev.deviceSid, mid, origin: dev.endpointOrigin || RELAY_ORIGIN }
  } catch { return null }
}

function decryptEncV2(payload, key) {
  // enc envelope body: <iv>.<authTag>.<ciphertext> (base64url, AES-256-GCM)
  const parts = payload.split('.')
  if (parts.length !== 3) throw new Error('enc:v2 payload 格式无效')
  const iv = Buffer.from(parts[0], 'base64url')
  const tag = Buffer.from(parts[1], 'base64url')
  const data = Buffer.from(parts[2], 'base64url')
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
}

/** Best-effort JWT acquisition. Returns '' when unavailable. */
function readJwt() {
  if (process.env.CODEPOCKET_ZCODE_JWT) return process.env.CODEPOCKET_ZCODE_JWT.trim()
  try {
    const cached = fs.readFileSync(path.join(os.homedir(), '.codepocket', 'zcode-jwt.txt'), 'utf8').trim()
    if (cached) return cached
  } catch {}
  try {
    const creds = JSON.parse(fs.readFileSync(path.join(V2, 'credentials.json'), 'utf8'))
    const raw = creds['zcodejwttoken'] || ''
    const m = /^enc:v2:os:[0-9a-f]+:(.+)$/s.exec(raw)
    if (!m) return ''
    let secret = ''
    try {
      secret = execSync(`security find-generic-password -s "${KEYCHAIN_SERVICE}" -w`, { timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
    } catch { return '' } // keychain denied/unavailable — needs one-time user approval
    if (!secret) return ''
    // keychain value is base64 of the raw 32-byte AES key (verified)
    const key = Buffer.from(secret, 'base64')
    if (key.length !== 32) return ''
    const jwt = decryptEncV2(m[1], key)
    if (jwt) {
      // cache so the keychain is only consulted when the cache is missing
      try {
        const dir = path.join(os.homedir(), '.codepocket')
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(path.join(dir, 'zcode-jwt.txt'), jwt, { mode: 0o600 })
      } catch {}
    }
    return jwt
  } catch { return '' }
}

/** Wipe the JWT cache so the next readJwt() goes back to the keychain. */
function refreshJwt() {
  try { fs.unlinkSync(path.join(os.homedir(), '.codepocket', 'zcode-jwt.txt')) } catch {}
  return readJwt()
}

// ── relay client ──

let client = null       // singleton
let clientPromise = null

function onSessionEvent(cb) { notifyCb = cb }
let notifyCb = () => {}

class ZcodeRelayClient {
  constructor() {
    this.ws = null
    this.seq = 0            // relay-level payload counter
    this.rpcSeq = 0         // rpc-frame seq — INDEPENDENT counter starting at 1 per bridge (verified)
    this.rpcId = 0
    this.taskViewEpoch = null
    this.taskViewSeq = 0
    this.conversationListenerId = null  // EventListen id for onDynamicConversationFrame
    // What the conversation stream last said about each session (raw id):
    // { revision, at }. A command on the queue has to name that revision
    // (see queueCommand). Kept apart from the overlay, which is dropped
    // when a turn ends — this is not.
    this.conversations = new Map()
    // Streaming overlay: live turn content from ws2 row deltas, keyed by raw
    // sessionId. The desktop store commits parts only when complete — this
    // buffer is what makes replies appear token-by-token on the phone.
    this.streamBuffers = new Map()
    this.pending = new Map()      // rpcId → {resolve, reject}
    this.listeners = new Map()    // rpcId → handler(data)
    this.bridge = null            // { bridgeSessionId, bridgeGeneration, workspaceKey, taskId?, bound? }
    this.workspaces = []          // what the desktop listed at bootstrap (see workspaceFor)
    this.workspacesFetchedAt = 0
    this.defaultWorkspaceKey = '' // where a new conversation is started
    this.ready = false
    this.debug = !!process.env.CODEPOCKET_ZCODE_DEBUG
  }

  /** Apply a conversation wire frame to the streaming buffer. */
  _applyStreamFrame(body) {
    try {
      const wire = Array.isArray(body) ? body[0] : body
      if (!wire || typeof wire !== 'object') return
      const topic = wire.topic || (wire.frame && wire.frame.topic) || ''
      if (!topic.startsWith('conversation/')) return
      const sid = topic.slice('conversation/'.length)
      const payload = wire.frame && wire.frame.payload
      if (!payload) return
      // A subscription opens with the whole state of the session
      if (payload.kind === 'snapshot' && payload.snapshot) this._noteRevision(sid, payload.snapshot.revision)
      let buf = this.streamBuffers.get(sid)
      if (!buf) {
        buf = { rows: new Map(), order: [], lastAt: 0, terminalAt: 0 }
        this.streamBuffers.set(sid, buf)
      }
      buf.lastAt = Date.now()
      const deltas = payload.deltas || []
      for (const op of deltas) {
        if (!op || typeof op !== 'object') continue
        if (op.op === 'row.appended' || op.op === 'row.upserted') {
          const row = op.row || {}
          if (!row.rowId) continue
          if (!buf.rows.has(row.rowId)) buf.order.push(row.rowId)
          const prev = buf.rows.get(row.rowId) || {}
          buf.rows.set(row.rowId, {
            kind: row.kind || prev.kind || 'text',
            text: typeof row.text === 'string' && row.text ? row.text : (prev.text || ''),
            name: row.name || row.toolName || prev.name,
          })
        } else if (op.op === 'row.delta') {
          const row = buf.rows.get(op.rowId)
          if (row && op.path === 'text' && typeof op.append === 'string') {
            row.text += op.append
          }
        } else if (op.op === 'state.updated') {
          // ZCode states the new revision with every change of its state
          if (op.patch) this._noteRevision(sid, op.patch.revision)
          const status = op.patch && op.patch.status
          if (status && status !== 'running') buf.terminalAt = Date.now()
        }
      }
    } catch { /* overlay must never break the relay */ }
  }

  /**
   * Live-turn overlay for a session, or null. Built from buffered stream rows.
   * Stale buffers (turn ended >8s ago, or silent >90s) are discarded.
   */
  getStreamOverlay(sessionIdRaw) {
    const sid = String(sessionIdRaw).replace(/^zcode:/, '')
    const buf = this.streamBuffers.get(sid)
    if (!buf) return null
    const now = Date.now()
    if (buf.terminalAt && now - buf.terminalAt > 8000) { this.streamBuffers.delete(sid); return null }
    if (!buf.terminalAt && now - buf.lastAt > 90000) { this.streamBuffers.delete(sid); return null }
    const blocks = []
    for (const rowId of buf.order) {
      const row = buf.rows.get(rowId)
      if (!row || !row.text) continue
      if (row.kind === 'reasoning') blocks.push({ type: 'thinking', text: row.text })
      else blocks.push({ type: 'text', text: row.text })
    }
    if (!blocks.length) return null
    return { id: 'zcode-live-' + buf.lastAt, blocks, updatedAt: buf.lastAt }
  }

  /** Remember the session's revision as the stream just stated it (anything but a count from zero up is not one). */
  _noteRevision(sid, revision) {
    if (!Number.isInteger(revision) || revision < 0) return
    this.conversations.set(sid, { revision, at: Date.now() })
  }

  /** The session's revision as last heard on the stream, or undefined — never a guess. */
  revisionOf(sessionIdRaw) {
    const seen = this.conversations.get(String(sessionIdRaw).replace(/^zcode:/, ''))
    return seen ? seen.revision : undefined
  }

  sendWire(obj) {
    if (!this.ws || this.ws.readyState !== 1) throw new Error('ZCode 中继未连接')
    this.ws.send(JSON.stringify(obj))
  }

  sendPayload(payload) {
    this.seq += 1
    this.sendWire({ type: 'data', client_ts: Math.floor(Date.now() / 1000), payload })
  }

  async request(method, params, timeoutMs = 20000) {
    const id = crypto.randomUUID()
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`ZCode 请求超时: ${method}`)) }, timeoutMs)
      this.pending.set(id, { resolve: v => { clearTimeout(t); resolve(v) }, reject: e => { clearTimeout(t); reject(e) } })
      this.sendPayload({ zcode_type: method, requestId: id, ...(params || {}) })
    })
  }

  handlePayload(p) {
    const zt = p.zcode_type
    if (this.debug) {
      let desc = JSON.stringify(p).slice(0, 220)
      if (zt === 'rpc-frame' && p.dataBase64) {
        try {
          const msg = rpc.decodeMessage(Buffer.from(p.dataBase64, 'base64'))
          desc = `rpc-frame type=${msg.type} id=${msg.header && msg.header[1]}` +
            (msg.type === 204 ? ' topic=' + ((Array.isArray(msg.body) ? msg.body[0] : msg.body) || {}).topic : '') +
            ' len=' + p.messageBytes
        } catch { /* keep raw desc */ }
      }
      console.log('[zcode-relay <<]', desc)
    }
    if (zt === 'mobile-task-view-request' && p.epoch) this.taskViewEpoch = p.epoch
    if (zt === 'bootstrap-response' || zt === 'workspace-list-response' || zt === 'workspace-bridge-ready' || zt === 'workspace-bridge-error') {
      const cb = this.pending.get(p.requestId)
      if (cb) {
        this.pending.delete(p.requestId)
        if (zt === 'workspace-bridge-error') cb.reject(new Error(p.error || 'bridge 打开失败'))
        else cb.resolve(p)
      }
      return
    }
    if (zt === 'app-error') {
      // request-scoped failure — reject matching pending by best effort
      if (p.requestId && this.pending.has(p.requestId)) {
        const cb = this.pending.get(p.requestId)
        this.pending.delete(p.requestId)
        cb.reject(new Error(p.error || 'ZCode 应用错误 (' + (p.reason || '?') + ')'))
      }
      return
    }
    if (zt !== 'rpc-frame' && zt !== 'rpc-frame-ack') return

    // relay-level sequencing: ack every received frame
    if (zt === 'rpc-frame' && p.messageSeq !== undefined && p.bridgeSessionId === this.bridge?.bridgeSessionId) {
      this.sendPayload({ zcode_type: 'rpc-frame-ack', bridgeSessionId: p.bridgeSessionId, bridgeGeneration: p.bridgeGeneration || 1, ackMessageSeq: p.messageSeq })
    }
    if (zt !== 'rpc-frame') return
    const data = Buffer.from(p.dataBase64, 'base64')
    let msg
    try { msg = rpc.decodeMessage(data) } catch { return }
    if (!msg.header) return
    const type = msg.header[0]
    const id = msg.header[1]

    if (type === rpc.RS.Initialize) { this.ready = true; notifyCb(); return }
    if (type === rpc.RS.PromiseSuccess || type === rpc.RS.PromiseError || type === rpc.RS.PromiseErrorObj) {
      const cb = this.pending.get(`rpc:${id}`)
      if (cb) {
        this.pending.delete(`rpc:${id}`)
        if (type === rpc.RS.PromiseSuccess) cb.resolve(msg.body)
        else cb.reject(Object.assign(new Error((msg.body && msg.body.message) || 'ZCode RPC 失败'), msg.body || {}))
      }
      return
    }
    if (type === rpc.RS.EventFire) {
      const h = this.listeners.get(id)
      if (h && msg.body !== undefined) h(msg.body)
      // Conversation deltas (reply streaming) → live overlay + notify so the
      // phone reloads. daemon-side broadcast is throttled.
      this._applyStreamFrame(msg.body)
      if (this.debug) console.log('[zcode-relay] event-fire:', JSON.stringify(msg.body).slice(0, 150))
      notifyCb()
      return
    }
  }

  /** Channel.call over the bridge RPC. */
  call(channel, method, arg, timeoutMs = 30000) {
    const id = ++this.rpcId
    const payload = rpc.encodeRequest(rpc.RT.Promise, id, channel, method, arg)
    this.rpcSeq += 1
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(`rpc:${id}`); reject(new Error(`ZCode RPC 超时: ${channel}.${method}`)) }, timeoutMs)
      this.pending.set(`rpc:${id}`, { resolve: v => { clearTimeout(t); resolve(v) }, reject: e => { clearTimeout(t); reject(e) } })
      this.sendPayload({
        zcode_type: 'rpc-frame',
        bridgeSessionId: this.bridge.bridgeSessionId,
        bridgeGeneration: this.bridge.bridgeGeneration || 1,
        seq: this.rpcSeq,
        messageSeq: this.rpcSeq,
        fragmentIndex: 0, fragmentCount: 1,
        messageBytes: payload.length,
        checksum: frameChecksum(payload),
        dataBase64: payload.toString('base64'),
      })
    })
  }

  async connect() {
    const cfg = readDeviceConfig()
    if (!cfg) throw new Error('未找到 ZCode 远控配置（请先在 ZCode 桌面端开启手机远控）')
    let jwt = readJwt()
    if (!jwt) throw new Error('ZCode 凭据不可用（需一次钥匙串授权或设置 CODEPOCKET_ZCODE_JWT）')

    let tokenRes = await fetch(`${cfg.origin}/api/v1/remote/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt },
      body: JSON.stringify({ role: 'terminal' }),
    })
    let tj = await tokenRes.json()
    // cached JWT expired → re-read from keychain once and retry
    if (!(tj.data && tj.data.token) && (tokenRes.status === 401 || tj.code === 401 || /auth/i.test(JSON.stringify(tj).slice(0, 200)))) {
      jwt = refreshJwt()
      if (jwt) {
        tokenRes = await fetch(`${cfg.origin}/api/v1/remote/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt },
          body: JSON.stringify({ role: 'terminal' }),
        })
        tj = await tokenRes.json()
      }
    }
    const token = tj.data && tj.data.token
    if (!token) throw new Error('ZCode token 获取失败: ' + JSON.stringify(tj).slice(0, 120))

    await new Promise((resolve, reject) => {
      const ws = this.ws = new WebSocket(`${cfg.origin.replace(/^http/, 'ws')}/api/v1/remote/ws2?token=${encodeURIComponent(token)}&mid=${encodeURIComponent(cfg.mid)}`)
      let settled = false
      const fail = (e) => {
        if (settled) { this.ready = false; notifyCb(); return }
        settled = true
        this.ws = null
        reject(new Error('ZCode 中继连接失败: ' + (e || '连接关闭')))
      }
      ws.on('error', () => fail('error'))
      ws.on('close', () => fail())
      ws.on('message', (raw) => {
        let m
        try { m = JSON.parse(raw.toString()) } catch { return }
        if (m.type === 'auth_ack' && m.pair_status === 'matched') {
          if (!settled) { settled = true; resolve() }
          return
        }
        if (m.type === 'error') {
          if (!settled) { settled = true; reject(new Error('ZCode 中继: ' + (m.code || 'error'))) }
          else { this.ready = false }
          notifyCb()
          return
        }
        if (m.type === 'data' && m.payload) {
          try { this.handlePayload(m.payload) } catch {}
        }
      })
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'auth_init', device_sid: cfg.sid, meta: { platform: 'web', version: '3.18.2', name: 'codepocket-connector' }, client_ts: Math.floor(Date.now() / 1000) }))
      })
    })

    // bootstrap + bridge — the relay binds bridge-open to the SAME
    // terminalClientSessionId used in bootstrap (verified in captured flow)
    this.terminalId = 'terminal-' + crypto.randomUUID()
    const boot = await this.request('bootstrap-request', { terminalClientSessionId: this.terminalId })
    this.workspaces = ((boot.result && Array.isArray(boot.result.workspaces)) ? boot.result.workspaces : []).filter(w => w && typeof w === 'object')
    this.workspacesFetchedAt = Date.now()
    if (!this.taskViewEpoch && boot.result && boot.result.mobileTaskViewEpoch) this.taskViewEpoch = boot.result.mobileTaskViewEpoch
    // Nothing is tied to a session yet (a new conversation lands here), so
    // start in a project folder rather than whichever one is listed first.
    const target = defaultWorkspace(this.workspaces, lastActiveWorkspace())
    if (!target) throw new Error('ZCode 桌面端没有可用的项目工作区')
    this.defaultWorkspaceKey = workspaceKey(target)

    // Agent handshake (verified from web client): sendConversationCommandV4
    // fails with fault.connection.handshakeRequired without these two calls,
    // and command envelopes must carry the SAME clientId as the handshake.
    // openBridge() performs it, so the id has to exist first.
    this.clientId = 'client-' + crypto.randomUUID()
    await this.openBridge(this.defaultWorkspaceKey, null)
    this.ready = true

    notifyCb()
    return true
  }

  async handshake() {
    await this.call('zcode-agent', 'helloConversationV4', undefined, 20000)
    await this.call('zcode-agent', 'initializeConversationV4', {
      kind: 'clientHello',
      protocolVersion: 3,
      clientId: this.clientId,
      clientKind: 'web',
      appVersion: 'unknown',
      capabilities: { workspaceHookReviewUi: true },
    }, 20000)
  }

  /**
   * Open a bridge for one workspace (optionally bound to a task) and redo the
   * agent handshake on it. A bridge is one connection on the desktop's side,
   * so whatever was attached to the previous one is gone.
   */
  async openBridge(key, taskId) {
    // the relay binds bridge-open to the SAME terminalClientSessionId used
    // in bootstrap (verified in captured flow)
    const bridgeRes = await this.request('workspace-bridge-open', {
      terminalClientSessionId: this.terminalId,
      bridgeSessionId: 'bridge-' + crypto.randomUUID(),
      bridgeGeneration: 1,
      workspaceKey: key,
      ...(taskId ? { taskId } : {}),
    })
    if (this.conversationListenerId !== null) this.listeners.delete(this.conversationListenerId)
    this.conversationListenerId = null
    this.bridge = {
      bridgeSessionId: bridgeRes.bridge.bridgeSessionId,
      bridgeGeneration: bridgeRes.bridge.bridgeGeneration || 1,
      workspaceKey: key,
      taskId: taskId || null,
      bound: false,
    }
    this.rpcSeq = 0   // rpc-frame seq starts at 1 again on every bridge (verified)
    await this.handshake()
  }

  /**
   * The listed workspace a session lives in — the only one the desktop
   * accepts it through. The list is fetched again (at most every 15 s) when
   * the folder is missing, in case it was opened after the link came up.
   * Resolves {key, path}, or null when the desktop does not have it open.
   */
  async workspaceFor(sessionIdRaw) {
    const directory = zcodeStore.sessionDirectory(sessionIdRaw)
    if (!directory) return null
    let found = findWorkspace(this.workspaces, directory)
    if (!found && Date.now() - this.workspacesFetchedAt > 15_000) {
      this.workspacesFetchedAt = Date.now()
      try {
        const res = await this.request('workspace-list-request', {}, 8000)
        const list = res && res.result && Array.isArray(res.result.workspaces) ? res.result.workspaces : null
        if (list) found = findWorkspace(this.workspaces = list.filter(w => w && typeof w === 'object'), directory)
      } catch { /* keep the list we have */ }
    }
    return found ? { key: workspaceKey(found), path: found.workspacePath } : null
  }

  /** Make sure the current bridge serves a session's workspace (a no-op when it already does or the folder is unknown). */
  async ensureWorkspace(sessionIdRaw) {
    const ws = await this.workspaceFor(sessionIdRaw)
    if (ws && this.bridge && ws.key !== this.bridge.workspaceKey) await this.openBridge(ws.key, null)
  }

  workspacePathFor(sessionIdRaw) {
    return zcodeStore.sessionDirectory(sessionIdRaw) || (this.bridge && this.bridge.workspaceKey) || ''
  }

  /**
   * Send a message where the desktop can act on it: on a bridge for the
   * session's workspace, and bound to the session when the desktop needs
   * that (verified: a session the bridge is not bound to answers
   * proto.sessionNotFound).
   */
  async sendTo(sessionIdRaw, text, attachments, options) {
    await this.ensureWorkspace(sessionIdRaw)
    let r
    try {
      r = await this.sendMessage(sessionIdRaw, text, attachments, options)
    } catch (e) {
      // a session this bridge cannot see is the same situation as sessionNotFound
      if (!LINEAGE_FAULT.test(String(e && e.message || e))) throw e
      r = { status: 'rejected', reasonCode: 'fault.subscribe.resumeFailed' }
    }
    if (r && r.status === 'rejected' && NEEDS_BIND.test(String(r.reasonCode || ''))) {
      await this.bindTask(sessionIdRaw)
      try {
        return await this.sendMessage(sessionIdRaw, text, attachments, options)
      } catch (e) {
        throw lineageHint(sessionIdRaw, e)
      }
    }
    return r
  }

  /**
   * One conversation command, in the envelope the desktop expects: the
   * clientId of the handshake, through the session's own workspace. What
   * belongs to the envelope itself rather than the payload (the revision a
   * command on the queue compares with) goes in `extra`.
   */
  async sendCommand(sessionIdRaw, type, payload, extra) {
    if (!this.bridge) throw new Error('ZCode 中继未连接')
    const sessionId = String(sessionIdRaw).replace(/^zcode:/, '')
    const envelope = {
      commandId: crypto.randomUUID(),
      clientId: this.clientId,
      sessionId,
      type,
      payload,
      issuedAt: Date.now(),
      ...extra,
    }
    return this.call('zcode-agent', 'sendConversationCommandV4', {
      workspacePath: this.workspacePathFor(sessionId),
      envelope,
    })
  }

  async sendMessage(sessionIdRaw, text, attachments, options = {}) {
    const payload = { text, mode: 'yolo', planEnabled: false, genUiContext: [] }
    // attachments = [{ref, fileName, mime, bytes}] staged by uploadAttachment()
    if (attachments && attachments.length) payload.attachments = attachments
    // How to take it while an answer is running — ZCode's own three
    if (DELIVERIES.indexOf(options.delivery) >= 0) payload.requestedDelivery = options.delivery
    // Messages waiting in the session, behind the answer or put on hold by a
    // stop: before one more goes in, the desktop asks its own user what to do
    // with those (清空队列 / 发送消息) and sends the answer along with their
    // ids. Here they are kept. ZCode looks at this only while the queue is on
    // hold, and ignores it the rest of the time.
    if (Array.isArray(options.heldQueueItemIds) && options.heldQueueItemIds.length) {
      payload.heldQueueDisposition = 'keepQueueAndSend'
      payload.expectedHeldQueueItemIds = options.heldQueueItemIds
    }
    const r = await this.sendCommand(sessionIdRaw, 'sendText', payload)
    // Accepted → notify immediately, so the phone shows it without waiting for
    // the first conversation event: from the store, or — queued behind an
    // answer that is still running — from ZCode's queue (zcodeStore.queuedInputs).
    if (!r || r.status === 'accepted') notifyCb()
    return r
  }

  /**
   * A command about the session that the desktop may turn down for more than
   * its shape (stop, sendQueuedNow): on the session's bridge — bound first
   * when the desktop needs that, as a message is — and with the folder hint a
   * message gets when the desktop will not take it through this one.
   */
  async commandTo(sessionIdRaw, type, payload, extra) {
    await this.ensureWorkspace(sessionIdRaw)
    let r
    try {
      r = await this.sendCommand(sessionIdRaw, type, payload, extra)
    } catch (e) {
      // a session this bridge cannot see is the same situation as sessionNotFound
      if (!LINEAGE_FAULT.test(String(e && e.message || e))) throw lineageHint(sessionIdRaw, e)
      r = { status: 'rejected', reasonCode: 'fault.subscribe.resumeFailed' }
    }
    if (r && r.status === 'rejected' && NEEDS_BIND.test(String(r.reasonCode || ''))) {
      await this.bindTask(sessionIdRaw)
      try {
        r = await this.sendCommand(sessionIdRaw, type, payload, extra)
      } catch (e) {
        throw lineageHint(sessionIdRaw, e)
      }
    }
    return r
  }

  /**
   * Stop the answer that is running: the conversation command ZCode's own
   * client sends for it (envelope type "stop"; the id of the execution to stop
   * is optional — its client sends {} when it has none). ZCode's own words on
   * what it does: 仅停止当前这一轮生成，队列中的后续消息会保留，需手动继续。
   */
  async stopTo(sessionIdRaw) {
    return this.commandTo(sessionIdRaw, 'stop', {})
  }

  /**
   * Deliver one waiting message now (the phone's 立即发送 on a queued bubble):
   * the conversation command ZCode has for it — its own client marks it as an
   * interrupt, because it cuts the answer that is running short and starts
   * with that message.
   */
  async sendQueuedNowTo(sessionIdRaw, queueItemId, baseRevision) {
    return this.commandTo(sessionIdRaw, 'sendQueuedNow', { queueItemId }, { baseRevision })
  }

  /**
   * Let a queue that a stop put on hold run again (the phone's 继续排队中的消息):
   * ZCode's own words on a stop — 仅停止当前这一轮生成，队列中的后续消息会保留，
   * 需手动继续 — and the command its client sends to continue.
   */
  async resumeQueueTo(sessionIdRaw, baseRevision) {
    return this.commandTo(sessionIdRaw, 'setAutoDrain', { autoDrain: true }, { baseRevision })
  }

  /**
   * Stage one attachment for the next message of a session; resolves
   * {ref, fileName, mime, bytes} for a sendText command's payload.attachments.
   * Same sequence as ZCode's own remote client: attachmentBeginV4 →
   * attachmentChunkV4 × N → attachmentCommitV4. The begin call answers
   * `staging` with the chunk index to resume from (or `committed` when that
   * upload is already in); the commit hands back the artifact ref.
   */
  async uploadAttachment(sessionIdRaw, file) {
    if (!this.bridge) throw new Error('ZCode 中继未连接')
    const bytes = file && file.bytes
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error('上传内容为空')
    if (bytes.length > ATTACHMENT_MAX_BYTES) {
      throw new Error(`图片太大，ZCode 单个附件上限是 ${Math.round(ATTACHMENT_MAX_BYTES / 1024 / 1024)} MB`)
    }
    const fileName = String(file.fileName || 'image')
    const mime = String(file.mime || 'application/octet-stream')
    await this.ensureWorkspace(sessionIdRaw)   // staged under the session's workspace, like the message that uses it
    const base = {
      workspacePath: this.workspacePathFor(sessionIdRaw),
      sessionId: String(sessionIdRaw).replace(/^zcode:/, ''),
      uploadId: `upload-${crypto.randomUUID()}`,
    }
    const totalChunks = Math.ceil(bytes.length / ATTACHMENT_CHUNK_BYTES)
    const staged = ref => ({ ref, fileName, mime, bytes: bytes.length })
    const began = await this.call('zcode-agent', 'attachmentBeginV4', {
      ...base,
      fileName,
      mime,
      totalBytes: bytes.length,
      totalChunks,
      checksum: 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex'),
    })
    try {
      if (began && began.state === 'committed') return staged(began.ref)
      const next = began && began.nextChunkIndex
      if (!Number.isInteger(next) || next < 0 || next > totalChunks) throw new Error('ZCode 附件上传进度异常')
      for (let i = next; i < totalChunks; i++) {
        const r = await this.call('zcode-agent', 'attachmentChunkV4', {
          ...base,
          chunkIndex: i,
          dataBase64: bytes.subarray(i * ATTACHMENT_CHUNK_BYTES, (i + 1) * ATTACHMENT_CHUNK_BYTES).toString('base64'),
        }, 60_000)
        if (!r || r.nextChunkIndex !== i + 1) throw new Error('ZCode 附件上传进度异常')
      }
      const done = await this.call('zcode-agent', 'attachmentCommitV4', base, 60_000)
      if (!done || typeof done.ref !== 'string' || !done.ref) throw new Error('ZCode 没有返回附件凭证')
      return staged(done.ref)
    } catch (e) {
      // nothing may be left referring to a half-staged upload — release it, as the official client does
      await this.call('zcode-agent', 'attachmentAbortV4', base, 10_000).catch(() => {})
      throw e
    }
  }

  /**
   * Create a NEW conversation on the desktop via the verified createSession
   * command (web-client shape: sessionId null + payload.workspaceId; the
   * accepted result carries the new sess_ id). First message is NOT sent —
   * the phone's composer sends it after landing on the session.
   */
  async createSession() {
    if (!this.bridge) throw new Error('ZCode 中继未连接')
    // a new conversation belongs in a project folder, not wherever the last message went
    if (this.defaultWorkspaceKey && this.bridge.workspaceKey !== this.defaultWorkspaceKey) await this.openBridge(this.defaultWorkspaceKey, null)
    const r = await this.call('zcode-agent', 'sendConversationCommandV4', {
      workspacePath: this.bridge.workspaceKey,
      envelope: {
        commandId: crypto.randomUUID(),
        clientId: this.clientId,
        sessionId: null,
        type: 'createSession',
        payload: {
          workspaceId: this.bridge.workspaceKey,
        },
        issuedAt: Date.now(),
      },
    }, 30000)
    if (!r || r.status !== 'accepted' || !(r.result && r.result.sessionId)) {
      throw new Error('ZCode 新建会话被拒: ' + JSON.stringify(r).slice(0, 160))
    }
    return 'zcode:' + r.result.sessionId
  }

  /**
   * Point the desktop at a session and send through a bridge bound to it
   * (verified: without setting the task view + taskId-bound bridge the send
   * is rejected with proto.sessionNotFound). Everything here — view, bridge,
   * subscribe, frame upstream — goes to the session's own workspace.
   */
  async bindTask(sessionIdRaw) {
    if (!this.bridge) throw new Error('ZCode 中继未连接')
    const sessionId = String(sessionIdRaw).replace(/^zcode:/, '')   // strip namespace prefix
    const ws = await this.workspaceFor(sessionId)
    if (this.bridge.taskId === sessionId && this.bridge.bound && (!ws || ws.key === this.bridge.workspaceKey)) return
    const key = ws ? ws.key : this.bridge.workspaceKey
    // 1. set the desktop's active task view + view state to the target session
    //    (verified from the captured web flow: both updates precede a successful send)
    if (this.taskViewEpoch) {
      this.sendPayload({
        zcode_type: 'mobile-task-view-update',
        epoch: this.taskViewEpoch,
        seq: ++this.taskViewSeq,
        bridgeSessionId: this.bridge.bridgeSessionId,
        bridgeGeneration: this.bridge.bridgeGeneration || 1,
        view: {
          workspacePath: key,
          taskId: sessionId,
        },
      })
      await new Promise(r => setTimeout(r, 500))
    }
    this.sendPayload({
      zcode_type: 'mobile-view-state-update',
      viewState: {
        activeWorkspaceKey: key,
        activeTaskId: sessionId,
        updatedAt: Date.now(),
      },
      deviceInfo: { platform: 'web', version: '3.18.2', name: 'codepocket-connector', updatedAt: Date.now() },
    })
    await new Promise(r => setTimeout(r, 500))
    // 2–3. bridge bound to the task, handshaked
    await this.openBridge(key, sessionId)
    // 4. subscribe to the conversation — this LOADS the session in the host
    //    (host.getRevision returns null → proto.sessionNotFound without it)
    try {
      const sub = await this.call('zcode-agent', 'subscribeConversationV4', {
        workspacePath: this.workspacePathFor(sessionId),
        sessionId,
        visibility: 'foreground',
      }, 30000)
      this.conversationSub = sub && (sub.ack || sub)
    } catch (e) {
      this.bridge.taskId = null   // not bound: the next send must try again, not skip this step
      throw lineageHint(sessionId, e)
    }
    // 5. attach the frame upstream — the web client's EventListen on
    //    onDynamicConversationFrame is what actually delivers deltas (the
    //    subscribe call alone never pushes events; verified the hard way).
    this.conversationListenerId = ++this.rpcId
    this.listeners.set(this.conversationListenerId, (data) => this._applyStreamFrame(data))
    const listenFrame = rpc.encodeRequest(rpc.RT.EventListen, this.conversationListenerId, 'zcode-agent', 'onDynamicConversationFrame', {
      workspacePath: key,
    })
    this.rpcSeq += 1
    this.sendPayload({
      zcode_type: 'rpc-frame',
      bridgeSessionId: this.bridge.bridgeSessionId,
      bridgeGeneration: this.bridge.bridgeGeneration || 1,
      seq: this.rpcSeq,
      messageSeq: this.rpcSeq,
      fragmentIndex: 0, fragmentCount: 1,
      messageBytes: listenFrame.length,
      checksum: frameChecksum(listenFrame),
      dataBase64: listenFrame.toString('base64'),
    })
    this.bridge.bound = true
    if (this.debug) console.log('[zcode-relay] conversation subscribed:', JSON.stringify(this.conversationSub).slice(0, 160))
  }

  close() {
    try { this.ws && this.ws.close() } catch {}
    this.ws = null
    this.bridge = null
    this.ready = false
  }
}

function crc32(buf) {
  let c, crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = (crc ^ buf[i]) & 0xff
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1
    crc = (crc >>> 8) ^ c
  }
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * Checksum field of an rpc-frame. The desktop's schema wants exactly 8 hex
 * digits: `toString(16)` alone drops leading zeros about one frame in
 * sixteen, and such a frame is rejected as an invalid payload — which takes
 * the whole bridge down with it.
 */
function frameChecksum(buf) {
  return { algorithm: 'crc32', value: crc32(buf).toString(16).padStart(8, '0') }
}

/** A send answered this way needs the session loaded through a task-bound bridge. */
const NEEDS_BIND = /sessionNotFound|notResident|lineage|resumeFailed/i
const LINEAGE_FAULT = /session-lineage-invalid|resumeFailed/i
/**
 * The link itself failing — a call nobody answered, a socket that went away,
 * the desktop reporting its side closed. Only these are worth a fresh
 * connection; matching loose words here once matched a folder named "closed".
 */
const LINK_FAILURE = /ZCode (RPC|请求) 超时|ZCode 中继|fault\.(connection|transport|relay)\.|degraded/i

/** The desktop refusing a session because its folder is not open, said in terms the phone can act on. */
function lineageHint(sessionIdRaw, e) {
  return LINEAGE_FAULT.test(String(e && e.message || e))
    ? new Error(`ZCode 桌面端没有打开这个会话所在的项目（${zcodeStore.sessionDirectory(sessionIdRaw) || '未知目录'}），请先在 ZCode 里打开它再发送`)
    : e
}

async function getClient() {
  if (client && client.ready && client.ws && client.ws.readyState === 1) return client
  if (clientPromise) return clientPromise
  clientPromise = (async () => {
    const c = new ZcodeRelayClient()
    try {
      await c.connect()
    } catch (e) {
      // connect() can fail AFTER the socket opened (bootstrap timeout, desktop
      // offline, handshake rejected). Close it, or the socket leaks and keeps
      // occupying the relay's one-terminal-per-device slot.
      c.close()
      throw e
    }
    client = c
    c.ws.on('close', () => { c.ready = false; if (client === c) client = null; notifyCb() })
    return c
  })()
  try {
    return await clientPromise
  } finally {
    clientPromise = null
  }
}

function isReady() { return !!(client && client.ready) }

function resetClient() {
  if (client) { try { client.close() } catch {} }
  client = null
  clientPromise = null
}

// ── attachments ──

/** Uploads this process staged that no message has used yet: id → {sessionId, ref, fileName, mime, bytes, at}. */
const uploads = new Map()

/** Stage a file for the next message of a session; resolves the path the mini program sends back as attachment.path. */
function upload(sessionId, file) {
  return getClient()
    .then(c => c.uploadAttachment(sessionId, file))
    .then(staged => {
      for (const [id, u] of uploads) if (Date.now() - u.at > ATTACHMENT_TTL_MS) uploads.delete(id)
      const id = `u${crypto.randomBytes(9).toString('base64url')}`
      uploads.set(id, { ...staged, sessionId: String(sessionId), at: Date.now() })
      return UPLOAD_PATH_PREFIX + id
    })
}

/** The staged uploads behind the mini program's attachments — all of them, or an error before anything is sent. */
function attachmentsFor(sessionId, list) {
  const out = []
  for (const a of Array.isArray(list) ? list : []) {
    const p = a && typeof a.path === 'string' && a.path.startsWith(UPLOAD_PATH_PREFIX) ? a.path : ''
    const u = p ? uploads.get(p.slice(UPLOAD_PATH_PREFIX.length)) : null
    if (!u || u.sessionId !== String(sessionId)) throw new Error('附件已失效，请重新添加')
    out.push({ ref: u.ref, fileName: u.fileName, mime: u.mime, bytes: u.bytes })
  }
  return out
}

// ZCode's own reasons for turning a message or a command down (the reason
// codes of its runtime), in words for the phone. `{what}` names the command.
const REASONS = {
  'proto.staleRevision': 'ZCode 那边的会话状态刚变了，没有接收{what}，请再试一次',
  'proto.staleLogEpoch': 'ZCode 那边的会话状态刚变了，没有接收{what}，请再试一次',
  'guard.heldQueueConfirmationStale': '排队中的消息刚变了，没有接收{what}，请再试一次',
  'heldQueueDispositionRequired': 'ZCode 里有停下来等待处理的排队消息，没有接收{what}：请先在 ZCode 桌面端处理它们',
  'sendQueuedNowRequiresRunning': 'ZCode 现在没有在回答，没有接收{what}：排队中的消息可以直接继续',
  'guard.queuePromotionBusy': 'ZCode 正在处理另一条排队中的消息，没有接收{what}，请稍后再试',
  'guard.queueItemReserved': '这条排队中的消息正在被处理，请稍后再试',
  'guard.queueItemEditLocked': '这条排队中的消息正在 ZCode 里被编辑，请稍后再试',
}

/** Did the desktop turn the command down — for this reason, when one is named? */
const turnedDown = (r, reason) => !!(
  r && typeof r.status === 'string' && TAKEN.indexOf(r.status) < 0 && (reason === undefined || r.reasonCode === reason)
)

/** Why the desktop would not take a command, in words the phone can act on. */
function refusalReason(sessionId, r, what = '这条消息') {
  const code = String((r && r.reasonCode) || '')
  const e = LINEAGE_FAULT.test(code)
    ? lineageHint(sessionId, new Error(code))
    : new Error(REASONS[code]
      ? REASONS[code].replace('{what}', what)
      : /sessionNotFound|notResident/i.test(code)
        ? `ZCode 桌面端里找不到这个会话，没有接收${what}：可能已被删除，或 ZCode 没有打开它所在的项目`
        : `ZCode 没有接收${what}（${code || '未说明原因'}）`)
  // Not 503: relay.js answers that with a resend, and the desktop has just said no
  e.status = 409
  return e
}

/**
 * One command on the link. A link that dropped gets one fresh link and one
 * more try. The desktop's answer comes back as it is.
 */
async function onLink(run) {
  const attempt = () => getClient().then(c => run(c))
  try {
    return await attempt()
  } catch (e) {
    // a wedged or dropped link is the one failure worth a second try
    if (!LINK_FAILURE.test(String(e && e.message || e))) throw e
    resetClient()
    return attempt()
  }
}

/** The same, with a desktop that turns the command down coming back as an error that says why (`what` names the command in it). */
async function viaLink(sessionId, what, run) {
  const r = await onLink(run)
  if (turnedDown(r)) throw refusalReason(sessionId, r, what)
  return r
}

async function sendMessage(sessionId, text, attachments, delivery) {
  const staged = attachmentsFor(sessionId, attachments)   // async on purpose: a bad attachment rejects, it never throws
  // The client sends on a bridge for the session's workspace and binds the
  // session only when the desktop asks for it; unconditional binding
  // destabilizes freshly-created runtimes.
  const asked = DELIVERIES.indexOf(delivery) >= 0 ? delivery : ''
  // The ways to take a message are ZCode's follow-up choices, and mean
  // something only while an answer is running: sent then, a message waits for
  // it (queue), cuts it short and goes now (startNow), or steers it (guide).
  // While nothing runs, each of them is an ordinary send.
  const answering = zcodeStore.answeringSessions().has(String(sessionId).replace(/^zcode:/, ''))
  const how = answering ? asked : ''
  if (how === 'guide' && staged.length) {
    // ZCode steers with text alone: asked to steer with a file, its own client
    // sends the file to the queue instead. Said here, before anything is sent.
    const e = new Error('引导当前任务不能带图片或文件：请去掉附件，或改用「加入队列」')
    e.status = 400
    throw e
  }
  const what = how === 'startNow' ? '这条消息（立即发送）' : how === 'guide' ? '这条消息（引导当前任务）' : '这条消息'
  const once = () => onLink(c => c.sendTo(sessionId, text, staged, { delivery: how, heldQueueItemIds: zcodeStore.queuedIds(sessionId) }))
  let r = await once()
  // What is waiting goes with the message (ZcodeRelayClient.sendMessage). ZCode
  // compares it with its own queue, and answers guard.heldQueueConfirmationStale
  // when the two differ: its queue has just changed, and the message goes once
  // more, as the queue is now.
  if (turnedDown(r, 'guard.heldQueueConfirmationStale')) r = await once()
  if (turnedDown(r)) throw refusalReason(sessionId, r, what)
  // an accepted message owns its uploads; a refused one leaves them for the retry
  if (r && r.status === 'accepted') {
    for (const a of Array.isArray(attachments) ? attachments : []) uploads.delete(String(a.path).slice(UPLOAD_PATH_PREFIX.length))
  }
  return r
}

/** The phone's 中止: stop the answer a session is running now (see ZcodeRelayClient.stopTo). */
function stopSession(sessionId) {
  return viaLink(sessionId, '停止请求', c => c.stopTo(sessionId))
}

/**
 * A command on the session's queue (sendQueuedNow, setAutoDrain). ZCode takes
 * one only when the envelope's baseRevision is the revision of the session's
 * state at that moment — the compare-and-swap of its own client, which reads
 * the revision off the conversation stream. So does this: the revision last
 * heard on the stream is named first. A stale or unknown one is turned down
 * with nothing done, and with the current revision in the answer, which the
 * command then names once more.
 */
async function queueCommand(sessionId, type, payload, what) {
  const once = current => onLink(c => {
    const heard = c.revisionOf(sessionId)
    return c.commandTo(sessionId, type, payload, { baseRevision: current !== undefined ? current : (heard === undefined ? -1 : heard) })
  })
  let r = await once()
  if (turnedDown(r, 'proto.staleRevision') && Number.isInteger(r.revisionAtDecision)) r = await once(r.revisionAtDecision)
  if (turnedDown(r)) throw refusalReason(sessionId, r, what)
  // The phone lists the session again on this, as it does after a message
  if (r && r.status === 'accepted') notifyCb()
  return r
}

/**
 * The phone's 立即发送 on a message that is waiting: ZCode cuts the answer
 * that is running short and starts with that message (see
 * ZcodeRelayClient.sendQueuedNowTo).
 */
function sendQueuedNow(sessionId, queueItemId) {
  return queueCommand(sessionId, 'sendQueuedNow', { queueItemId }, '立即发送请求')
}

/** The phone's 继续排队中的消息, for a queue that a stop put on hold (see ZcodeRelayClient.resumeQueueTo). */
function resumeQueue(sessionId) {
  return queueCommand(sessionId, 'setAutoDrain', { autoDrain: true }, '继续排队消息的请求')
}

function createSession() {
  const attempt = () => getClient().then(c => c.createSession())
  return attempt().catch(e => {
    const msg = String(e && e.message || e)
    if (LINK_FAILURE.test(msg)) {
      resetClient()
      return attempt()
    }
    throw e
  })
}

function liveInfo() {
  return { connected: isReady(), caps: LIVE_CAPS }
}

/** Module-level overlay peek (null when not connected). */
function peekStreamOverlay(sessionId) {
  return client ? client.getStreamOverlay(sessionId) : null
}

module.exports = {
  LIVE_CAPS, ATTACHMENT_MAX_BYTES, UPLOAD_PATH_PREFIX, readDeviceConfig, readJwt,
  DELIVERIES, TAKEN,
  getClient, sendMessage, stopSession, sendQueuedNow, resumeQueue, upload, createSession, isReady, liveInfo, onSessionEvent,
  peekStreamOverlay,
  // for the connector's tests: the envelope logic is on the client, and the
  // real one opens a socket to ZCode's relay in its constructor chain
  ZcodeRelayClient,
  refusalReason,
}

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
 *
 * Note: the relay allows ONE terminal per device — connecting kicks the
 * user's phone/browser remote session (and vice versa).
 */
const { execSync } = require('child_process')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { WebSocket } = require('ws')
const rpc = require('./zcodeRpc')

const ZCODE_HOME = path.join(os.homedir(), '.zcode')
const V2 = path.join(ZCODE_HOME, 'v2')
const RELAY_ORIGIN = 'https://zcode.z.ai'
const KEYCHAIN_SERVICE = 'ZCode Credential Encryption'

const LIVE_CAPS = {
  send: true, stop: false, resume: true, approve: false, question: false,
  attachments: false, permissionMode: false, queue: false, compact: false,
  share: true, spawn: false,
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
    // Streaming overlay: live turn content from ws2 row deltas, keyed by raw
    // sessionId. The desktop store commits parts only when complete — this
    // buffer is what makes replies appear token-by-token on the phone.
    this.streamBuffers = new Map()
    this.pending = new Map()      // rpcId → {resolve, reject}
    this.listeners = new Map()    // rpcId → handler(data)
    this.bridge = null            // { bridgeSessionId, bridgeGeneration, workspaceKey }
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
    if (zt === 'bootstrap-response' || zt === 'workspace-bridge-ready' || zt === 'workspace-bridge-error') {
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
        checksum: { algorithm: 'crc32', value: crc32(payload).toString(16) },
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
    const workspaces = (boot.result && boot.result.workspaces) || []
    const target = workspaces.find(w => w.kind !== 'remote' || (w.workspaceIdentity && w.remoteSessionId)) || workspaces[0]
    if (!target) throw new Error('ZCode 桌面端没有可用的项目工作区')
    const key = target.workspaceIdentity || target.workspacePath
    const bridgeRes = await this.request('workspace-bridge-open', {
      terminalClientSessionId: this.terminalId,
      bridgeSessionId: 'bridge-' + crypto.randomUUID(),
      bridgeGeneration: 1,
      workspaceKey: key,
    })
    this.bridge = {
      bridgeSessionId: bridgeRes.bridge.bridgeSessionId,
      bridgeGeneration: bridgeRes.bridge.bridgeGeneration || 1,
      workspaceKey: key,
    }
    this.ready = true

    // Agent handshake (verified from web client): sendConversationCommandV4
    // fails with fault.connection.handshakeRequired without these two calls,
    // and command envelopes must carry the SAME clientId as the handshake.
    this.clientId = 'client-' + crypto.randomUUID()
    await this.call('zcode-agent', 'helloConversationV4', undefined, 20000)
    await this.call('zcode-agent', 'initializeConversationV4', {
      kind: 'clientHello',
      protocolVersion: 3,
      clientId: this.clientId,
      clientKind: 'web',
      appVersion: 'unknown',
      capabilities: { workspaceHookReviewUi: true },
    }, 20000)

    notifyCb()
    return true
  }

  async sendMessage(sessionIdRaw, text) {
    if (!this.bridge) throw new Error('ZCode 中继未连接')
    const sessionId = String(sessionIdRaw).replace(/^zcode:/, '')
    const envelope = {
      commandId: crypto.randomUUID(),
      clientId: this.clientId,
      sessionId,
      type: 'sendText',
      payload: {
        text,
        mode: 'yolo',
        planEnabled: false,
        genUiContext: [],
      },
      issuedAt: Date.now(),
    }
    const r = await this.call('zcode-agent', 'sendConversationCommandV4', {
      workspacePath: this.bridge.workspaceKey.startsWith('/') ? this.bridge.workspaceKey : this.bridge.workspaceKey,
      envelope,
    })
    // Accepted → the user message lands in the store; notify immediately so
    // the phone shows it without waiting for the first conversation event.
    if (!r || r.status === 'accepted') notifyCb()
    return r
  }

  /**
   * Create a NEW conversation on the desktop via the verified createSession
   * command (web-client shape: sessionId null + payload.workspaceId; the
   * accepted result carries the new sess_ id). First message is NOT sent —
   * the phone's composer sends it after landing on the session.
   */
  async createSession() {
    if (!this.bridge) throw new Error('ZCode 中继未连接')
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

  /** Open (or re-open) the workspace bridge bound to a specific task so the
   *  agent channel can resolve its sessionId (verified: without setting the
   *  task view + taskId-bound bridge the send is rejected with
   *  proto.sessionNotFound). */
  async bindTask(sessionIdRaw) {
    if (!this.bridge) throw new Error('ZCode 中继未连接')
    const sessionId = String(sessionIdRaw).replace(/^zcode:/, '')   // strip namespace prefix
    if (this.bridge.taskId === sessionId) return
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
          workspacePath: this.bridge.workspaceKey,
          taskId: sessionId,
        },
      })
      await new Promise(r => setTimeout(r, 500))
    }
    this.sendPayload({
      zcode_type: 'mobile-view-state-update',
      viewState: {
        activeWorkspaceKey: this.bridge.workspaceKey,
        activeTaskId: sessionId,
        updatedAt: Date.now(),
      },
      deviceInfo: { platform: 'web', version: '3.18.2', name: 'codepocket-connector', updatedAt: Date.now() },
    })
    await new Promise(r => setTimeout(r, 500))
    // 2. re-open the bridge bound to the task
    const bridgeRes = await this.request('workspace-bridge-open', {
      terminalClientSessionId: this.terminalId,
      bridgeSessionId: 'bridge-' + crypto.randomUUID(),
      bridgeGeneration: 1,
      workspaceKey: this.bridge.workspaceKey,
      taskId: sessionId,
    })
    this.bridge = {
      bridgeSessionId: bridgeRes.bridge.bridgeSessionId,
      bridgeGeneration: bridgeRes.bridge.bridgeGeneration || 1,
      workspaceKey: this.bridge.workspaceKey,
      taskId: sessionId,
    }
    this.rpcSeq = 0
    // 3. re-handshake on the new bridge with the same clientId
    await this.call('zcode-agent', 'helloConversationV4', undefined, 20000)
    await this.call('zcode-agent', 'initializeConversationV4', {
      kind: 'clientHello',
      protocolVersion: 3,
      clientId: this.clientId,
      clientKind: 'web',
      appVersion: 'unknown',
      capabilities: { workspaceHookReviewUi: true },
    }, 20000)
    // 4. subscribe to the conversation — this LOADS the session in the host
    //    (host.getRevision returns null → proto.sessionNotFound without it)
    const sub = await this.call('zcode-agent', 'subscribeConversationV4', {
      workspacePath: this.bridge.workspaceKey,
      sessionId,
      visibility: 'foreground',
    }, 30000)
    this.conversationSub = sub && (sub.ack || sub)
    // 5. attach the frame upstream — the web client's EventListen on
    //    onDynamicConversationFrame is what actually delivers deltas (the
    //    subscribe call alone never pushes events; verified the hard way).
    if (this.conversationListenerId === null) {
      this.conversationListenerId = ++this.rpcId
      this.listeners.set(this.conversationListenerId, (data) => this._applyStreamFrame(data))
      const listenFrame = rpc.encodeRequest(rpc.RT.EventListen, this.conversationListenerId, 'zcode-agent', 'onDynamicConversationFrame', {
        workspacePath: this.bridge.workspaceKey,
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
        checksum: { algorithm: 'crc32', value: crc32(listenFrame).toString(16) },
        dataBase64: listenFrame.toString('base64'),
      })
      if (this.debug) console.log('[zcode-relay] conversation frame upstream attached, listen id:', this.conversationListenerId)
    }
    if (this.debug) console.log('[zcode-relay] conversation subscribed:', JSON.stringify(this.conversationSub).slice(0, 160))
  }

  close() {
    try { this.ws && this.ws.close() } catch {}
    this.ws = null
    this.bridge = null
    this.ready = false
  }
}

// crc32 for relay checksum field (server verified it accepts; kept for wire fidelity)
function crc32(buf) {
  let c, crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = (crc ^ buf[i]) & 0xff
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1
    crc = (crc >>> 8) ^ c
  }
  return (crc ^ 0xffffffff) >>> 0
}

async function getClient() {
  if (client && client.ready && client.ws && client.ws.readyState === 1) return client
  if (clientPromise) return clientPromise
  clientPromise = (async () => {
    const c = new ZcodeRelayClient()
    await c.connect()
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

function sendMessage(sessionId, text) {
  // Try the CURRENT bridge first — fresh sessions and already-bound sessions
  // send directly (verified). Only sessionNotFound triggers a task re-bind;
  // unconditional bindTask destabilizes freshly-created runtimes.
  const direct = () => getClient().then(c => c.sendMessage(String(sessionId).replace(/^zcode:/, ''), text))
  const withBind = () => getClient().then(async c => {
    await c.bindTask(sessionId)
    return c.sendMessage(String(sessionId).replace(/^zcode:/, ''), text)
  })
  return direct().then(r => {
    if (r && r.status === 'rejected' && /sessionNotFound/i.test(String(r.reasonCode || ''))) {
      return withBind()
    }
    return r
  }).catch(e => {
    const msg = String(e && e.message || e)
    if (/超时|timeout|not ready|未连接|closed|degraded/i.test(msg)) {
      resetClient()
      return withBind()
    }
    throw e
  })
}

function createSession() {
  const attempt = () => getClient().then(c => c.createSession())
  return attempt().catch(e => {
    const msg = String(e && e.message || e)
    if (/超时|timeout|not ready|未连接|closed|degraded/i.test(msg)) {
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
  LIVE_CAPS, readDeviceConfig, readJwt,
  getClient, sendMessage, createSession, isReady, liveInfo, onSessionEvent,
  peekStreamOverlay,
}

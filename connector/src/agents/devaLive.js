/**
 * Deva live control via the official phone channel ("Deva 手机版").
 *
 * The desktop app has no CLI or local API; its phone web client talks an
 * end-to-end encrypted JSON-frame protocol over WebSocket (verified against the
 * v0.1.18 source: shared/remote-web.ts, shared/remote-crypto.ts,
 * main/services/remote/web/{server,secure,adapter}.ts):
 *   1. transport — the LAN server ws://<host>:<port>/d/<deskId>/ws (default
 *      port 17800; Deva keeps it up while a LAN device exists) or a relay
 *      wss://<relay>/d/<deskId>/ws. The connector sits on the same machine, so
 *      a LAN pairing is dialed over loopback.
 *   2. handshake (plaintext) — {t:'hi', v:1, k:'pair'|'resume', id, e, n} →
 *      {t:'hi', e, m}. Shared secret = the one-time pairing ticket or the
 *      device key; session keys = HKDF(X25519). The first sealed frame must be
 *      `hello`; every later frame is {t:'x', d} (ChaCha20-Poly1305, sequence
 *      nonce), and any frame that fails to decrypt ends the connection.
 *   3. pair → `paired` {device, key}; the device key is what `resume` uses.
 *   4. frames — send / stop / new / action / archive; the desk pushes
 *      sessions / session / prompt so the list stays live.
 *   5. attachments (main/services/remote/web/files.ts) — up_begin → up_chunk × N
 *      → up_end hands back an upload id; `send` references those ids in `files`
 *      and the desk forgets them once the message goes out.
 *
 * This module is the phone: node:crypto for the handshake (cross-checked
 * against Deva's own @noble/* implementation), `ws` for the socket. The protocol
 * is an internal surface, not a public API — every frame is read through type
 * guards so a Deva upgrade degrades to "unsupported", not a crash.
 *
 * Note: the channel exists only while Deva runs, and Deva brings the port up
 * only for a paired LAN device. The loop below therefore reconnects with
 * backoff instead of giving up.
 */
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { WebSocket } = require('ws')

const index = require('./devaIndex')

const WEB_PROTOCOL_VERSION = 1
const CRYPTO_VERSION = 1
const DEVICE_NAME = 'CodePocket'
const DEFAULT_PORT = 17800
const OFFICIAL_RELAY = 'https://m.deva.chat'

/** Deva closes a connection that has not finished the handshake by then. */
const AUTH_TIMEOUT_MS = 15_000
const REQUEST_TIMEOUT_MS = 30_000
const PING_EVERY_MS = 20_000
const DEAD_AFTER_MS = 50_000
const RECONNECT_MIN_MS = 1_000
const RECONNECT_MAX_MS = 60_000
const CREDS_POLL_MS = 10_000

// Same numbers as Deva's own web client (FILE_CHUNK_BYTES / MAX_UPLOAD_BYTES).
const UPLOAD_CHUNK_BYTES = 192 * 1024
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024
const UPLOAD_END_TIMEOUT_MS = 60_000
const UPLOAD_KEEP_MS = 2 * 60 * 60_000   // the desk keeps a finished upload this long, waiting for its message
const BUFFER_HIGH = 1024 * 1024          // stop feeding the socket while this much is still queued
/** What the upload route returns as attachment.path; the id after it goes into `send.files`. */
const UPLOAD_PATH_PREFIX = 'deva-upload:'

const CONFIG_DIR = path.join(os.homedir(), '.codepocket')
const CREDS_FILE = path.join(CONFIG_DIR, 'deva.json')
const DEVA_CONFIG = path.join(index.DEVA_HOME, 'config.json')

const LIVE_CAPS = {
  send: true, stop: true, resume: true, approve: true, question: true,
  attachments: true, permissionMode: false, queue: true, compact: false,
  share: true, spawn: true,
}

// ── credentials ──

/** { device, key, deskId, url } saved by `codepocket deva-pair`, or null. */
function readCreds() {
  try {
    const c = JSON.parse(fs.readFileSync(CREDS_FILE, 'utf8'))
    if (!c || typeof c.device !== 'string' || typeof c.key !== 'string') return null
    const key = Buffer.from(c.key, 'base64url')
    if (key.length !== 32) return null
    return {
      device: c.device,
      key,
      deskId: typeof c.deskId === 'string' ? c.deskId : '',
      url: typeof c.url === 'string' ? c.url : '',
    }
  } catch { return null }
}

function saveCreds(c) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true })
  // The device key lets its holder drive Deva exactly like the user can, so
  // the file is owner-only from the moment it exists (a chmod afterwards left
  // a window in which it was world-readable; it is kept for a file that an
  // older version already wrote)
  const data = JSON.stringify({ ...c, key: Buffer.from(c.key).toString('base64url'), pairedAt: Date.now() }, null, 2)
  fs.writeFileSync(CREDS_FILE, data, { mode: 0o600 })
  try { fs.chmodSync(CREDS_FILE, 0o600) } catch {}
}

function forgetCreds() {
  try { fs.unlinkSync(CREDS_FILE) } catch {}
}

/** The "Deva 手机版" entry of ~/.deva/config.json (port, desk id, devices), if Deva has one. */
function webBot() {
  try {
    const cfg = JSON.parse(fs.readFileSync(DEVA_CONFIG, 'utf8'))
    const bots = cfg && cfg.remote && Array.isArray(cfg.remote.bots) ? cfg.remote.bots : []
    return bots.filter(b => b && b.platform === 'web').sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))[0] || null
  } catch { return null }
}

/** http(s)://host[/path] → ws(s)://host[/path], no trailing slash (remote/web/relay.ts relayWsBase). */
function relayWsBase(url) {
  let u
  try { u = new URL(url.trim()) } catch { return '' }
  if (u.protocol === 'http:') u.protocol = 'ws:'
  else if (u.protocol === 'https:') u.protocol = 'wss:'
  else if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return ''
  u.hash = ''
  u.search = ''
  return u.href.replace(/\/+$/, '')
}

/**
 * Where to reach Deva for this device. Read from Deva's config on every
 * attempt so a port change there is picked up without re-pairing; the URL
 * saved at pairing is the fallback for a config that no longer has the entry.
 */
function resolveUrl(creds) {
  const bot = webBot()
  // No Deva config to read (other machine, moved home): fall back to where pairing worked.
  if (!bot) return creds.url
  const settings = bot.settings || {}
  const deskId = typeof settings.deskId === 'string' ? settings.deskId : creds.deskId
  if (!deskId) return creds.url
  const dev = ((bot && Array.isArray(bot.users)) ? bot.users : []).find(u => u && u.id === creds.device)
  if (dev && dev.via === 'relay') {
    const relay = relayWsBase(typeof settings.relayUrl === 'string' && settings.relayUrl ? settings.relayUrl : OFFICIAL_RELAY)
    return relay ? `${relay}/d/${encodeURIComponent(deskId)}/ws` : creds.url
  }
  const port = Number.isInteger(settings.port) && settings.port >= 1024 && settings.port <= 65535 ? settings.port : DEFAULT_PORT
  return `ws://127.0.0.1:${port}/d/${encodeURIComponent(deskId)}/ws`
}

// ── pairing link ──

/** Ticket as it appears in a pairing link: `<id>.<32-byte secret>`, both base64url. */
function parseTicket(raw) {
  const m = /^([A-Za-z0-9_-]{6,40})\.([A-Za-z0-9_-]{40,48})$/.exec(String(raw || ''))
  if (!m) return null
  const secret = Buffer.from(m[2], 'base64url')
  return secret.length === 32 ? { id: m[1], secret } : null
}

function isLocalAddress(host) {
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return true
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.address === host) return true
  }
  return false
}

/**
 * The link Deva's phone panel copies: `http://<lan-ip>:17800/#d=<deskId>&p=<ticket>&n=<name>`
 * for LAN, `https://<relay>/#d=…&p=…` for a relay. The fragment never travels
 * to the server, so the ticket only ever exists on this machine.
 */
function parsePairLink(link) {
  let u
  try { u = new URL(String(link || '').trim().replace(/^["']|["']$/g, '')) } catch { return null }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  const q = new URLSearchParams(u.hash.replace(/^#/, ''))
  const deskId = q.get('d')
  const ticket = parseTicket(q.get('p'))
  if (!deskId || !ticket) return null
  // A LAN link carries the machine's own address — we are on that machine.
  const base = isLocalAddress(u.hostname)
    ? `ws://127.0.0.1:${u.port || DEFAULT_PORT}`
    : `${u.protocol === 'https:' ? 'wss' : 'ws'}://${u.host}`
  return { deskId, ticket, url: `${base}/d/${encodeURIComponent(deskId)}/ws` }
}

// ── handshake & secure channel (shared/remote-crypto.ts, phone side) ──

// DER SPKI prefix for a raw X25519 key (RFC 8410)
const X25519_SPKI = Buffer.from('302a300506032b656e032100', 'hex')

/** 12-byte nonce: four zero bytes + big-endian frame counter. */
function nonceOf(counter) {
  const n = Buffer.alloc(12)
  n.writeBigUInt64BE(BigInt(counter), 4)
  return n
}

class SecureChannel {
  constructor(sendKey, recvKey) {
    this.sendKey = sendKey
    this.recvKey = recvKey
    this.sendSeq = 0
    this.recvSeq = 0
  }

  seal(payload) {
    const cipher = crypto.createCipheriv('chacha20-poly1305', this.sendKey, nonceOf(this.sendSeq++))
    const plain = Buffer.from(JSON.stringify(payload), 'utf8')
    return { t: 'x', d: Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]).toString('base64url') }
  }

  /** undefined on any authentication failure (tamper / replay / wrong key) — the caller must disconnect. */
  open(frame) {
    const box = Buffer.from(typeof frame.d === 'string' ? frame.d : '', 'base64url')
    if (box.length < 16) return undefined
    const decipher = crypto.createDecipheriv('chacha20-poly1305', this.recvKey, nonceOf(this.recvSeq))
    decipher.setAuthTag(box.subarray(box.length - 16))
    let plain
    try { plain = Buffer.concat([decipher.update(box.subarray(0, box.length - 16)), decipher.final()]) } catch { return undefined }
    this.recvSeq++
    try { return JSON.parse(plain.toString('utf8')) } catch { return undefined }
  }
}

function phoneHello(kind, id) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519')
  const e = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url')
  return { hi: { t: 'hi', v: CRYPTO_VERSION, k: kind, id, e, n: crypto.randomBytes(16).toString('base64url') }, privateKey }
}

/** Verify the desk knows `secret` and derive the two session keys; null when it does not. */
function finishHello(hi, privateKey, secret, reply) {
  const deskPub = Buffer.from(typeof reply.e === 'string' ? reply.e : '', 'base64url')
  const mac = Buffer.from(typeof reply.m === 'string' ? reply.m : '', 'base64url')
  if (deskPub.length !== 32 || !mac.length) return null
  const digest = crypto.createHash('sha256')
    .update(`deva-e2e/${CRYPTO_VERSION}|${hi.k}|${hi.id}|`)
    .update(Buffer.from(hi.e, 'base64url'))
    .update(Buffer.from(hi.n, 'base64url'))
    .update(deskPub)
    .digest()
  const expect = crypto.createHmac('sha256', secret).update('desk').update(digest).digest()
  if (mac.length !== expect.length || !crypto.timingSafeEqual(mac, expect)) return null
  const shared = crypto.diffieHellman({
    privateKey,
    publicKey: crypto.createPublicKey({ key: Buffer.concat([X25519_SPKI, deskPub]), format: 'der', type: 'spki' }),
  })
  const okm = Buffer.from(crypto.hkdfSync('sha256', shared, secret, digest, 64))
  return new SecureChannel(okm.subarray(0, 32), okm.subarray(32, 64))
}

// ── client ──

const isOpen = p => !!p && typeof p === 'object' && p.view && p.view.state === 'open'
const sessionMap = list => new Map((Array.isArray(list) ? list : []).filter(s => s && typeof s.id === 'string').map(s => [s.id, s]))
const promptMap = list => new Map((Array.isArray(list) ? list : []).filter(isOpen).map(p => [p.view.key, p]))

class DevaClient {
  /** `auth` is {device, key} to resume a pairing or {ticket} to make one. */
  constructor(auth) {
    this.auth = auth
    this.ws = null
    this.channel = null
    this.helloKeys = null        // our ephemeral X25519 pair until the desk answers
    this.ready = false
    this.fatal = ''              // why the connection ended: removed | auth | offline | connect | timeout
    this.error = ''
    this.lastRx = 0
    this.beat = null
    this.deadline = null
    this.settle = null
    this.onEnd = null            // set by the loop: called once when the connection is over, however it ended
    this.ended = false
    this.waiters = new Set()
    this.sessions = new Map()    // raw session id → WebSession the desk last pushed
    this.prompts = new Map()     // card key → open WebPrompt
    this.rid = 0
    this.device = auth.device || ''
    this.deskId = ''
  }

  /** Resolves on the desk's `ok` (handshake + hello done); rejects with the reason otherwise. */
  open(url) {
    return new Promise((resolve, reject) => {
      let settled = false
      this.settle = (err) => {
        if (settled) return
        settled = true
        clearTimeout(this.deadline)   // the handshake is over — a live connection must not be cut by it
        if (err) reject(err)
        else resolve(this)
      }
      this.deadline = setTimeout(() => {
        this.error = 'Deva 握手超时'
        this.terminate('timeout')
      }, AUTH_TIMEOUT_MS + 5_000)

      const ws = new WebSocket(url, { handshakeTimeout: AUTH_TIMEOUT_MS })
      this.ws = ws
      ws.on('open', () => {
        const resuming = !!this.auth.key
        this.helloKeys = phoneHello(resuming ? 'resume' : 'pair', resuming ? this.auth.device : this.auth.ticket.id)
        this.lastRx = Date.now()
        ws.send(JSON.stringify(this.helloKeys.hi))
        // A plaintext ping is accepted before and after the handshake; a
        // half-open socket (sleep, network switch) otherwise goes unnoticed.
        this.beat = setInterval(() => {
          if (Date.now() - this.lastRx > DEAD_AFTER_MS) return this.terminate('offline')
          if (ws.readyState === WebSocket.OPEN) ws.send('{"t":"ping"}')
        }, PING_EVERY_MS)
      })
      ws.on('message', (data, isBinary) => {
        if (isBinary) return
        this.lastRx = Date.now()
        this.onText(data.toString())
      })
      ws.on('error', (err) => {
        this.error = `连不上 Deva：${err.message}`
        this.terminate('connect')
      })
      ws.on('close', () => {
        this.teardown()
        this.end(new Error(this.error || (this.fatal === 'offline' ? 'Deva 没有连上中继' : 'Deva 连接已断开')))
      })
    })
  }

  onText(text) {
    let f
    try { f = JSON.parse(text) } catch { return }
    if (!f || typeof f !== 'object' || f.t === 'pong') return

    if (f.t === 'hi') {
      if (this.channel || !this.helloKeys) return this.terminate('auth')
      this.channel = finishHello(this.helloKeys.hi, this.helloKeys.privateKey, this.auth.key || this.auth.ticket.secret, f)
      if (!this.channel) {
        // The desk could not prove it holds our secret: not our computer, or a
        // ticket / device that is no longer valid.
        this.error = this.auth.key ? '这台设备已在 Deva 里被移除，请重新配对' : '配对链接无效或已使用，请在 Deva 里重新复制'
        return this.terminate(this.auth.key ? 'removed' : 'auth')
      }
      return this.send({ t: 'hello', v: WEB_PROTOCOL_VERSION, name: DEVICE_NAME, kind: 'browser' })
    }
    if (f.t === 'err') {
      this.error = String(f.message || 'Deva 拒绝了连接')
      return this.terminate(f.code === 'auth' && f.removed ? 'removed' : String(f.code || 'err'))
    }
    if (f.t === 'offline') return this.terminate('offline')
    if (f.t !== 'x') return
    if (!this.channel) return this.terminate('auth')
    const payload = this.channel.open(f)
    if (!payload || typeof payload.t !== 'string') return this.terminate('auth')   // secure.ts drops the socket on any undecryptable frame
    this.onFrame(payload)
  }

  onFrame(f) {
    switch (f.t) {
      case 'paired': {
        const key = Buffer.from(typeof f.key === 'string' ? f.key : '', 'base64url')
        if (this.auth.ticket && typeof f.device === 'string' && key.length === 32) {
          this.auth = { device: f.device, key }   // every later connection resumes with this
          this.device = f.device
        }
        return
      }
      case 'ok':
        this.ready = true
        if (f.device && typeof f.device.id === 'string') this.device = f.device.id
        this.deskId = f.desk && typeof f.desk.id === 'string' ? f.desk.id : ''
        this.sessions = sessionMap(f.sessions)
        this.prompts = promptMap(f.prompts)
        return this.settle(null)
      case 'sessions':
        this.sessions = sessionMap(f.list)
        return notifyChange()
      case 'session':
        if (f.s && typeof f.s.id === 'string') {
          this.sessions.set(f.s.id, f.s)
          notifyChange()
        }
        return
      case 'session_gone':
        if (typeof f.sid === 'string' && this.sessions.delete(f.sid)) notifyChange()
        return
      case 'prompt':
        if (f.p && typeof f.p.view === 'object' && typeof f.p.view.key === 'string') {
          if (isOpen(f.p)) this.prompts.set(f.p.view.key, f.p)
          else this.prompts.delete(f.p.view.key)
          notifyChange()
        }
        return
      case 'removed':
        this.error = '这台设备已在 Deva 里被移除，请重新配对'
        return this.terminate('removed')
      case 'notice':
        return notifyChange()
      default:
        break   // sent / created / result / history / err / personas / tasks — only the first three are ever waited for
    }
    // A sealed `err` (bad_request / gone) answers one request without ending
    // the connection — hand it to whoever has been waiting longest.
    if (f.t === 'err') {
      const first = this.waiters.values().next().value
      if (first) {
        this.waiters.delete(first)
        clearTimeout(first.timer)
        first.resolve(f)
      }
      return
    }
    for (const w of [...this.waiters]) {
      if (!w.match(f)) continue
      this.waiters.delete(w)
      clearTimeout(w.timer)
      w.resolve(f)
    }
  }

  send(frame) {
    if (this.ws && this.channel && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(this.channel.seal(frame)))
  }

  /** Send a frame and wait for the desk frame `match` accepts. */
  request(frame, match, timeout = REQUEST_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (!this.ready) return reject(new Error('Deva 未连接'))
      const w = { match, resolve, reject }
      w.timer = setTimeout(() => {
        this.waiters.delete(w)
        reject(new Error('Deva 响应超时'))
      }, timeout)
      this.waiters.add(w)
      this.send(frame)
    })
  }

  /** Like `request` but sends nothing. `cancel()` retires the waiter and resolves the promise with null. */
  watch(match, timeout = REQUEST_TIMEOUT_MS) {
    let w = null
    const promise = new Promise((resolve, reject) => {
      if (!this.ready) return reject(new Error('Deva 未连接'))
      w = { match, resolve, reject }
      w.timer = setTimeout(() => {
        this.waiters.delete(w)
        reject(new Error('Deva 响应超时'))
      }, timeout)
      this.waiters.add(w)
    })
    return {
      promise,
      cancel: () => {
        if (w && this.waiters.delete(w)) { clearTimeout(w.timer); w.resolve(null) }
      },
    }
  }

  /**
   * Resolve true when the socket can take more data (or false once this
   * connection is gone), so a large upload streams instead of buffering whole.
   */
  drain() {
    return new Promise((resolve) => {
      const ws = this.ws
      const tick = () => {
        if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return resolve(false)
        if (ws.bufferedAmount <= BUFFER_HIGH) return resolve(true)
        setTimeout(tick, 25)
      }
      tick()
    })
  }

  terminate(reason) {
    if (!this.fatal) this.fatal = reason
    this.close()
  }

  close() {
    this.ready = false
    if (this.beat) clearInterval(this.beat)
    this.beat = null
    this.rejectAll()
    const ws = this.ws
    this.ws = null
    if (ws) {
      ws.removeAllListeners()
      try { ws.close() } catch {}
      setTimeout(() => { try { ws.terminate() } catch {} }, 2000).unref?.()
    }
    this.end(new Error(this.error || 'Deva 连接已断开'))
  }

  /** The socket is gone already (close event): forget it and fail whatever was in flight. */
  teardown() {
    this.ready = false
    if (this.beat) clearInterval(this.beat)
    this.beat = null
    this.ws = null
    this.rejectAll()
  }

  /** Once per connection, however it ended: settles a pending open() and tells the loop. */
  end(err) {
    clearTimeout(this.deadline)
    if (this.ended) return
    this.ended = true
    if (this.settle) this.settle(err)
    if (this.onEnd) this.onEnd(err)
  }

  rejectAll() {
    for (const w of [...this.waiters]) {
      this.waiters.delete(w)
      clearTimeout(w.timer)
      w.reject(new Error(this.error || 'Deva 连接已断开'))
    }
  }
}

// ── connection loop ──

let client = null          // the one live connection; null while disconnected
let state = 'off'          // off | unpaired | connecting | ready | error
let lastError = ''
let started = false
let attempt = 0
let reconnectTimer = null
let watchedDevice = undefined
let notifyCb = () => {}    // wired by connector: broadcast SSE session-updated

function onSessionEvent(cb) { notifyCb = cb }
function notifyChange() { notifyCb() }

function setState(next, error) {
  state = next
  lastError = error || ''
}

/** Keep one connection to Deva for as long as this process runs (idempotent). */
function start() {
  if (started) return
  started = true
  connect()
  // Pairing happens in another process (`codepocket deva-pair`), and the desk
  // can remove this device at any time — pick both up without a restart.
  const watch = setInterval(() => {
    const creds = readCreds()
    if (!creds) {
      if (watchedDevice !== null) {
        watchedDevice = null
        forgetUploads()
        if (client) { const c = client; client = null; c.close() }
        setState('unpaired')
        notifyCb()
      }
      return
    }
    if (creds.device !== watchedDevice) return connect()
    if (!client && !reconnectTimer) connect()
  }, CREDS_POLL_MS)
  if (watch.unref) watch.unref()
}

function shutdown() {
  started = false
  clearTimeout(reconnectTimer)
  reconnectTimer = null
  if (client) { const c = client; client = null; c.close() }
  setState('off')
}

function connect() {
  clearTimeout(reconnectTimer)
  reconnectTimer = null
  const creds = readCreds()
  if (!creds) {
    watchedDevice = null
    forgetUploads()
    setState('unpaired')
    return
  }
  watchedDevice = creds.device
  const url = resolveUrl(creds)
  if (!url) {
    attempt++
    setState('error', '未连上 Deva：请先在 Deva 的「手机」面板添加「Deva 手机版」')
    return schedule()
  }
  if (client) { const old = client; client = null; old.close() }   // re-paired to another device: drop the old link
  const c = new DevaClient(creds)
  client = c
  setState('connecting')
  // `done` covers this attempt only: resolved once the desk said ok, rejected
  // when the attempt fails. A connection that dies later is `lost()`'s business.
  let rejectDone = () => {}
  c.done = new Promise((resolve, reject) => { rejectDone = reject; c.resolveDone = resolve })
  c.done.catch(() => {})   // nobody may be waiting on this attempt — a rejection must not crash the daemon
  c.onEnd = (err) => { lost(c, err); rejectDone(err) }
  c.open(url).then(
    () => {
      if (client === c) {
        attempt = 0
        setState('ready')
        notifyCb()
      }
      c.resolveDone(c)
    },
    () => {}   // failures arrive through onEnd
  )
}

/** A connection to Deva is over: forget it and line up the next attempt (or stop, if the device is gone). */
function lost(c, e) {
  if (client !== c) return
  client = null
  if (c.fatal === 'removed') {
    // The desk dropped this device: its key is dead, stop retrying with it.
    forgetCreds()
    forgetUploads()
    watchedDevice = null
    setState('unpaired', e.message)
    notifyCb()
    return
  }
  attempt++
  setState(c.fatal === 'offline' ? 'connecting' : 'error', e.message)
  notifyCb()
  schedule()
}

function schedule() {
  if (!started || reconnectTimer) return
  const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.min(attempt - 1, 6))
  reconnectTimer = setTimeout(connect, delay)
}

/** The connected client, connecting right now if needed. Rejects with the reason when that fails. */
async function ensureConnected() {
  if (isReady()) return client
  if (!readCreds()) throw new Error('Deva 尚未配对：在 Deva 的「手机」面板复制链接，然后运行 codepocket deva-pair <链接>')
  if (!client) connect()   // do not sit out a pending backoff when the phone is asking for something now
  return client ? client.done : Promise.reject(new Error(lastError || 'Deva 连接失败'))
}

function isReady() { return !!(client && client.ready) }
function isPaired() { return !!readCreds() }

// ── session view for the router ──

function promptSession(p) {
  return (p.member && typeof p.member.sid === 'string' ? p.member.sid : '') || (p.view && p.view.sessionId) || ''
}

/** Open cards of one session in the hub's pending-request shape (null for kinds the phone cannot show). */
function requestOf(key, p) {
  const v = p.view || {}
  const base = { requestId: key, questions: [] }
  switch (v.kind) {
    case 'ask': {
      const questions = (Array.isArray(v.questions) ? v.questions : []).map(q => ({
        question: String(q && q.question || ''),
        options: (Array.isArray(q && q.options) ? q.options : []).map(o => ({ label: String(o && o.label || ''), description: String(o && o.description || '') })),
        // Deva's ask_user lets a question have no options: it wants free text
        // (`q<i>_text` on the way back). The phone's card gets an input for it.
        ...(Array.isArray(q && q.options) && q.options.length === 0 ? { freeText: true } : {}),
        ...(q && q.required === false ? { required: false } : {}),
      }))
      return {
        ...base,
        tool: 'ask_user',
        kind: 'question',
        questions,
        arguments: questions.length ? '' : '（这道题没有内容，请在电脑上作答）',
      }
    }
    case 'plan':
      return { ...base, tool: 'exit_plan', kind: 'plan', arguments: String(v.plan || '') }
    case 'mount':
      return { ...base, tool: 'mount_workspace', kind: 'permission', arguments: `${v.question || 'Deva 请求挂载一个文件夹'}\n\n（手机上只能选择跳过挂载）` }
    case 'autotask':
      return { ...base, tool: 'create_task', kind: 'permission', arguments: `创建定时任务「${v.title || ''}」${v.schedule ? `\n${v.schedule}` : ''}` }
    case 'agent':
      return { ...base, tool: 'propose_agent', kind: 'permission', arguments: `添加新角色「${v.name || ''}」${v.desc ? `\n${v.desc}` : ''}` }
    default:
      return null
  }
}

/** What the router needs to merge live state into the file-backed view. */
function view() {
  if (!isReady()) {
    return { connected: false, states: new Map(), pending: new Map(), caps: index.READONLY_CAPS, requests: () => ({}) }
  }
  const pending = new Map()
  const bySession = new Map()
  for (const [key, p] of client.prompts) {
    const sid = promptSession(p)
    const req = requestOf(key, p)
    if (!sid || !req) continue
    pending.set(sid, (pending.get(sid) || 0) + 1)
    if (!bySession.has(sid)) bySession.set(sid, {})
    bySession.get(sid)[key] = req
  }
  return { connected: true, states: client.sessions, pending, caps: LIVE_CAPS, requests: sid => bySession.get(sid) || {} }
}

// ── operations ──

function newSessionId() {
  return `sess_${Date.now().toString(36)}_${crypto.randomInt(0, 36 ** 8).toString(36)}`
}

/** The desk's answer to one of our requests; an `err` frame carries the failure in `message`. */
function reply(f, fallback) {
  if (!f || typeof f !== 'object') throw new Error(fallback)
  if (f.t === 'err') throw new Error(String(f.message || fallback))
  return f
}

// ── attachments ──

/** Upload ids this device handed out and the desk has not consumed yet: id → {name, mime, size, at}. */
const uploads = new Map()

function sweepUploads() {
  const cutoff = Date.now() - UPLOAD_KEEP_MS
  for (const [uid, u] of uploads) if (u.at < cutoff) uploads.delete(uid)
}

/**
 * Upload one attachment for the next message; resolves the id to pass in `send.files`.
 * Mirrors Deva's own web client: up_begin → up_chunk × N → up_end. The desk binds
 * the upload to this device and drops it when the message using it is sent.
 */
async function upload(name, buf, mime = '') {
  if (!Buffer.isBuffer(buf) || !buf.length) throw new Error('上传内容为空')
  if (buf.length > MAX_UPLOAD_BYTES) {
    throw new Error(`文件太大，Deva 的手机上传上限是 ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB`)
  }
  const c = await ensureConnected()
  const uid = `u${crypto.randomBytes(9).toString('base64url')}`   // [\w-]{4,40} as the desk requires
  const began = reply(
    await c.request({ t: 'up_begin', uid, name: String(name || 'image'), size: buf.length, mime: String(mime || '') }, m => m.t === 'upload' && m.uid === uid),
    'Deva 没能开始接收上传')
  if (began.state !== 'ready') throw new Error(String(began.message || 'Deva 拒绝了上传'))
  // A chunk the desk cannot write makes it drop the upload at once and ignore
  // up_end — watch for that frame so a broken transfer fails here, not at a timeout.
  const failed = c.watch(m => m.t === 'upload' && m.uid === uid && m.state === 'failed', UPLOAD_END_TIMEOUT_MS)
  try {
    let seq = 0
    for (let off = 0; off < buf.length; off += UPLOAD_CHUNK_BYTES) {
      if (!(await c.drain())) throw new Error('Deva 连接已断开，上传中断')
      c.send({ t: 'up_chunk', uid, seq: seq++, data: buf.subarray(off, off + UPLOAD_CHUNK_BYTES).toString('base64url') })
      const early = await Promise.race([failed.promise, new Promise(r => setImmediate(r))])
      if (early) throw new Error(String(early.message || '上传失败'))
    }
    const done = reply(
      await Promise.race([
        c.request({ t: 'up_end', uid }, m => m.t === 'upload' && m.uid === uid && m.state !== 'ready', UPLOAD_END_TIMEOUT_MS),
        failed.promise,   // still armed: the desk may drop the upload after the last chunk left here
      ]),
      'Deva 没有确认上传')
    if (done.state !== 'done') throw new Error(String(done.message || '上传失败'))
  } catch (e) {
    c.send({ t: 'up_cancel', uid })
    throw e
  } finally {
    failed.cancel()
  }
  sweepUploads()
  uploads.set(uid, { name: String(name || 'image'), mime: String(mime || ''), size: buf.length, at: Date.now() })
  return uid
}

/** The upload id an attachment carries (the path the upload route handed back), or ''. */
function uploadIdOf(att) {
  const p = att && typeof att.path === 'string' ? att.path : ''
  return p.startsWith(UPLOAD_PATH_PREFIX) ? p.slice(UPLOAD_PATH_PREFIX.length) : ''
}

/**
 * Send a message; resolves {ok, inserted} (inserted = it was queued into a running
 * turn). `attachments` are the mini program's {path, …} descriptors; ones that do
 * not point at one of our uploads are refused before anything reaches the desk.
 */
async function sendMessage(sessionId, text, attachments) {
  const c = await ensureConnected()
  const sid = index.rawId(sessionId)
  const files = []
  for (const a of Array.isArray(attachments) ? attachments : []) {
    const uid = uploadIdOf(a)
    if (!uid) throw new Error('附件格式不对，请重新添加')
    if (!uploads.has(uid)) throw new Error('附件已失效，请重新添加')
    files.push(uid)
  }
  const body = typeof text === 'string' ? text.trim() : ''
  if (!body && !files.length) throw new Error('消息为空')
  const cid = `c${++c.rid}`
  const f = reply(
    await c.request({ t: 'send', sid, text: body, cid, ...(files.length ? { files } : {}) }, m => m.t === 'sent' && m.cid === cid),
    'Deva 没能发送这条消息')
  if (f.ok !== true) {
    // Busy turns take no attachments, and the uploads survive for a retry; "expired"
    // means the desk no longer has them, so stop offering them.
    if (/失效/.test(String(f.message || ''))) for (const uid of files) uploads.delete(uid)
    throw new Error(String(f.message || 'Deva 没能发送这条消息'))
  }
  for (const uid of files) uploads.delete(uid)
  notifyCb()   // the session turns busy right away; the desk's own push follows
  return { ok: true, inserted: /插入/.test(String(f.message || '')) }
}

function forgetUploads() { uploads.clear() }

/** Abort the running turn. The protocol has no acknowledgement for `stop`. */
async function stop(sessionId) {
  const c = await ensureConnected()
  c.send({ t: 'stop', sid: index.rawId(sessionId) })
  return { ok: true }
}

async function archive(sessionId, archived) {
  const c = await ensureConnected()
  const sid = index.rawId(sessionId)
  const rid = `r${++c.rid}`
  const f = reply(
    await c.request({ t: 'archive', rid, sid, archived: archived !== false }, m => m.t === 'result' && m.rid === rid),
    '归档失败')
  if (f.ok !== true) throw new Error(String(f.message || '归档失败'))
  return { ok: true }
}

/** New conversation on the desktop; resolves the namespaced session id. */
async function createSession(personaId) {
  const c = await ensureConnected()
  const rid = `r${++c.rid}`
  const sid = newSessionId()
  const f = reply(
    await c.request({ t: 'new', rid, sid, ...(typeof personaId === 'string' && personaId ? { personaId } : {}) }, m => m.t === 'created' && m.rid === rid),
    'Deva 没能新建对话')
  if (f.error || typeof f.sid !== 'string') throw new Error(String(f.error || 'Deva 没能新建对话'))
  return index.sessionId(f.sid)
}

/**
 * Answer an interaction card with the phone's approve / deny. What that means
 * depends on the card (remote/hub.ts onAction):
 *   plan      approve → approve            deny → ignore
 *   ask       approve → the picked options deny → no answer; Deva refuses a
 *             required question with a message the phone can show
 *   mount     both → skip (the only remote choice Deva offers)
 *   autotask  approve → create             deny → dismiss
 *   agent     approve → accept             deny → reject
 */
async function respond(sessionId, key, decision, body) {
  const c = await ensureConnected()
  const p = c.prompts.get(String(key))
  if (!isOpen(p)) throw new Error('这张卡片已经处理过了')
  const v = p.view
  const value = { k: v.kind, key: v.key }
  const form = {}
  const yes = decision !== 'deny'
  if (v.kind === 'plan') value.d = yes ? 'approve' : 'ignore'
  else if (v.kind === 'ask') {
    const answers = (body && typeof body.answers === 'object' && body.answers) || {}
    ;(Array.isArray(v.questions) ? v.questions : []).forEach((q, i) => {
      const a = answers[i] !== undefined ? answers[i] : answers[String(i)]
      const freeText = Array.isArray(q && q.options) && q.options.length === 0
      if (freeText) {
        // the form shape Deva reads for a free-text answer
        if (typeof a === 'string' && a.trim()) form[`q${i}_text`] = a.trim()
        else if (Array.isArray(a) && typeof a[0] === 'string' && a[0].trim()) form[`q${i}_text`] = a[0].trim()
        return
      }
      if (typeof a === 'string' && a.trim()) form[`q${i}`] = a.trim()
      else if (Array.isArray(a)) form[`q${i}`] = a.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim())
    })
  } else if (v.kind === 'autotask') { value.sid = v.sessionId; value.tool = v.key; value.a = yes ? 'create' : 'dismiss' }
  else if (v.kind === 'agent') { value.sid = v.sessionId; value.tool = v.key; value.a = yes ? 'accept' : 'reject' }
  const rid = `r${++c.rid}`
  const f = reply(
    await c.request({ t: 'action', rid, key: v.key, value, form }, m => m.t === 'result' && m.rid === rid),
    '操作失败')
  if (f.ok !== true) throw new Error(String(f.message || '操作失败'))
  return { ok: true, message: String(f.message || '') }
}

// ── pairing (run by `codepocket deva-pair` in its own process) ──

async function pair(link) {
  const parsed = parsePairLink(link)
  if (!parsed) throw new Error('配对链接格式不对：应形如 http://192.168.x.x:17800/#d=…&p=…')
  const c = new DevaClient({ ticket: parsed.ticket })
  await c.open(parsed.url)
  c.close()   // the daemon owns connections; this one only turns the ticket into a device key
  if (!c.auth.key) throw new Error('Deva 没有返回设备凭证，请重新配对')
  saveCreds({ deskId: c.deskId || parsed.deskId, device: c.auth.device, key: c.auth.key, url: parsed.url })
  return { device: c.auth.device, deskId: c.deskId || parsed.deskId }
}

function unpair() {
  forgetCreds()
}

function status() {
  const creds = readCreds()
  const bot = webBot()
  const mine = bot && Array.isArray(bot.users) ? bot.users.find(u => u && creds && u.id === creds.device) : null
  return {
    paired: !!creds,
    state,
    error: lastError,
    device: creds ? creds.device : '',
    // Deva side: whether the phone channel exists, is enabled, and how this device reaches it
    channel: bot ? { enabled: bot.enabled !== false, via: mine ? mine.via : '', devices: (bot.users || []).length } : null,
  }
}

module.exports = {
  LIVE_CAPS, CREDS_FILE, MAX_UPLOAD_BYTES, UPLOAD_PATH_PREFIX,
  start, shutdown, isReady, isPaired,
  view, sendMessage, upload, stop, archive, createSession, respond,
  pair, unpair, status, parsePairLink,
  onSessionEvent,
}

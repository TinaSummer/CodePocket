/**
 * Relay WebSocket 客户端 — 所有通信都通过一个 WebSocket 连接
 *
 * 协议:
 *   → { type: "pair", token: "abc...def" }
 *   → { type: "rest-request", requestId, method, path, body? }
 *   ← { type: "paired", sessionToken }
 *   ← { type: "sse-event", event }
 *   ← { type: "rest-response", requestId, status, data }
 */

let socketTask = null
let isConnected = false
let isPaired = false       // True only after server confirms pairing
let connectGeneration = 0  // Prevents stale handlers from interfering
let onEventCallback = null
let onConnectedCallback = null
let reconnectTimer = null
let reconnectAttempts = 0
// Pairing is paused after a pair-error the relay tells us to back off from.
// Stored as a deadline, not a flag: rate_limited lifts itself once the relay's
// window has elapsed (it used to stop the client for the rest of the process,
// because the still-open socket never sent another pair frame); invalid_key
// never lifts on its own — setup has to re-register a key.
let stoppedUntil = 0
let rateLimited = false  // true from a rate_limited reply until the next pair reply
let resumeTimer = null
let socketOpening = false  // true between wx.connectSocket and onOpen/onClose/onError
const MAX_RECONNECT = 20
// relay/src/index.js forgets a failure 5 min after the LAST failure recorded
// for our IP; the margin covers other clients behind the same NAT.
const RATE_LIMIT_RETRY_MS = 5 * 60 * 1000 + 15 * 1000
// Once the reconnect budget is spent on hub_offline, the (healthy) socket is
// kept and pairing is retried on it at this cadence instead of waiting for a relaunch
const REPAIR_INTERVAL = 20000
// Pages re-pair through connect() / autoConnect(); a re-pair on an already-open
// socket is never sent faster than this
const PAIR_DEBOUNCE = 2000
const pendingQueue = []
let onPhoneActionCallback = null
// Pages that show a link indicator (the chat mascot) subscribe here; fired
// whenever the paired / relay-only / offline verdict below changes, so they
// never show 「已连接」 on a default that nobody re-checked.
let onStatusCallback = null
let lastLinkState = null
let pingInterval = null
let probeTimer = null
let repairTimer = null
let lastPairAt = 0
let lastPongAt = 0  // any inbound frame refreshes this — the watchdog tears down silent links
const PING_INTERVAL = 15000
const PONG_TIMEOUT = 35000  // fast dead-link detection (2 missed pings + grace)
const RECONNECT_DELAYS = [300, 800, 1500, 3000, 5000, 10000, 15000, 30000]

const defaultConfig = require('./config')
let localConfig = {}
try { localConfig = require('./config.local') } catch {}

const RELAY_URL = localConfig.relayUrl || defaultConfig.relayUrl

function getRelayUrl() {
  // Priority: user-saved (wx.storage) > build-time config
  try {
    const saved = wx.getStorageSync('custom_relay_url')
    if (saved) return saved
  } catch {}
  return RELAY_URL
}

function getHttpUrl() {
  // Strip the scheme first, then only a TRAILING /ws. The old
  // `.replace('/ws', '')` hit the first "/ws" anywhere in the string, so
  // wss://ws.example.com/ws became wss:/.example.com/ws and every share
  // request (upload + share-preview) went nowhere.
  return getRelayUrl()
    .replace(/^wss:\/\//, 'https://')
    .replace(/^ws:\/\//, 'http://')
    .replace(/\/ws\/?$/, '')
}

function isStopped() { return Date.now() < stoppedUntil }

/**
 * The verdict a link indicator should show:
 *   'paired' — relay socket up and the hub answered the pair (requests go through)
 *   'relay'  — socket up, hub not answering (hub_offline / budget spent): the
 *              app is reachable but the computer is not
 *   'off'    — no socket
 * isConnected() alone says "relay" for the middle case; settings and the
 * mascot used to disagree on exactly that.
 */
function linkState() {
  if (!isConnected) return 'off'
  return isPaired ? 'paired' : 'relay'
}

// Called after every isConnected/isPaired change (and after a pair reply):
// compares to the last notified verdict, so pages get one event per change.
function notifyStatus() {
  const s = linkState()
  if (s === lastLinkState) return
  lastLinkState = s
  if (onStatusCallback) { try { onStatusCallback(s) } catch {} }
}

/**
 * Rejection for a request made during a pair-error pause (rate limit, invalid
 * key). `message` is what the request's own timeout would have reported —
 * pages already read it as "link unusable right now" and name the rate limit
 * themselves through isRateLimited().
 */
function pausedError(message) {
  const err = new Error(message)
  err.paused = true
  return err
}

function clearTimers() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
  if (pingInterval) { clearInterval(pingInterval); pingInterval = null }
  if (probeTimer) { clearTimeout(probeTimer); probeTimer = null }
  if (repairTimer) { clearTimeout(repairTimer); repairTimer = null }
}

// The rate-limit resume timer must survive onClose/onError (they call
// clearTimers and then refuse to schedule a reconnect while stopped), so it is
// cleared only where a fresh pair is already on its way.
function clearResumeTimer() {
  if (resumeTimer) { clearTimeout(resumeTimer); resumeTimer = null }
}

// After a rate_limited reply: wait out the relay's window, then pair again on
// the same socket (or a new one if the link died meanwhile).
function scheduleResume() {
  clearResumeTimer()
  resumeTimer = setTimeout(() => {
    resumeTimer = null
    // This fires exactly at the deadline, so don't test isStopped() here: at
    // that instant it is already false, which used to make the resume a no-op.
    if (isPaired) return  // the pause was lifted some other way
    stoppedUntil = 0
    rateLimited = false  // the pages show the rate-limit line until a pair reply comes
    if (isConnected && socketTask) sendPairFrame(true)
    else _connect(onEventCallback)
  }, Math.max(0, stoppedUntil - Date.now()))
}

// Pair on the live socket with the stored tokens + key. `force` skips the
// debounce (the socket just opened, or the slow repair timer fired) and is the
// only form that goes out during a pair-error pause — no caller does that: the
// resume timer and the user both lift the pause first (see connect()).
function sendPairFrame(force) {
  if (!socketTask || !isConnected) return
  if (!force && isStopped()) return
  const now = Date.now()
  if (!force && now - lastPairAt < PAIR_DEBOUNCE) return
  lastPairAt = now
  const key = wx.getStorageSync('relay_key') || ''
  const ct = wx.getStorageSync('client_token') || ''
  const st = wx.getStorageSync('session_token') || ''
  if (key || ct || st) {
    socketTask.send({ data: JSON.stringify({ type: 'pair', token: '', key, clientToken: ct, sessionToken: st }) })
  }
}

function flushPendingQueue() {
  if (!isConnected || !isPaired || !socketTask) return
  while (pendingQueue.length > 0) {
    const item = pendingQueue.shift()
    const data = item && item.msg
    if (!data) continue
    if (data.type !== 'pair' && Date.now() - (item.at || 0) > 30000) continue
    try { socketTask.send({ data: JSON.stringify(data) }) } catch {}
  }
}

// Two kinds of connect, and the difference is a pair-error pause (rate limit,
// invalid key):
//   connect() / forceReconnect()   the user asked for it (setup page pairing,
//                                  app launch) — these lift the pause
//   _connect() / _reopenSocket()   the client's own doing (reconnect timer,
//                                  resume timer, dead-link recovery) — these
//                                  leave the pause alone: pairing again inside
//                                  the relay's rate-limit window only bounces
//                                  us back into it, with a later deadline
function _connect(onEvent, onConnected) {
  if (onEvent) onEventCallback = onEvent
  if (onConnected) onConnectedCallback = onConnected

  // Already connected — just update callbacks
  if (isConnected && socketTask) {
    // Connected but never paired (the hub stayed offline until the reconnect
    // budget ran out): re-pair instead of returning silently, or the app stays
    // stuck until it is relaunched.
    if (!isPaired) sendPairFrame()
    // Only a paired link is "connected" to a page: a relay-only socket would
    // otherwise flip the mascot to 「已连接」 the moment the chat page opens
    if (onConnectedCallback && isPaired) onConnectedCallback()
    notifyStatus()
    return
  }
  // Handshake already in flight (app.onLaunch connected on cold start) —
  // swap callbacks instead of tearing the socket down and redoing TLS/WS.
  if (socketOpening && socketTask) return
  _openSocket()
}

function connect(onEvent, onConnected) {
  stoppedUntil = 0
  rateLimited = false
  _connect(onEvent, onConnected)
}

// Forget the current socket and start a fresh handshake.
function _reopenSocket() {
  clearTimers()
  if (socketTask) {
    try { socketTask.close({ fail() {} }) } catch {}
    socketTask = null
  }
  isConnected = false
  isPaired = false
  socketOpening = false
  notifyStatus()
  _openSocket()
}

// Force-close any existing socket and re-establish from scratch (the relay
// address changed).
function forceReconnect(onEvent, onConnected) {
  if (onEvent) onEventCallback = onEvent
  if (onConnected) onConnectedCallback = onConnected
  stoppedUntil = 0
  rateLimited = false
  _reopenSocket()  // the new socket pairs in onOpen
}

// Called on page onShow(): detect half-dead TCP sockets left over from
// backgrounding WeChat in 3s instead of waiting for a 35s heartbeat timeout.
function ensureAlive(onEvent) {
  if (onEvent) onEventCallback = onEvent
  if (isStopped()) return
  if (!isConnected || !socketTask) {
    if (!socketOpening) autoConnect(onEventCallback)
    return
  }
  // Unpaired because the relay rate-limited us, and the window has elapsed
  // since (timers are frozen while the app is in the background): pair again
  // now instead of idling until the resume timer gets its turn.
  if (rateLimited && !isPaired) sendPairFrame()
  if (Date.now() - lastPongAt < 5000) return
  if (probeTimer) return
  const sentAt = Date.now()
  try { socketTask.send({ data: JSON.stringify({ type: 'ping' }) }) } catch {
    _reopenSocket()
    return
  }
  probeTimer = setTimeout(() => {
    probeTimer = null
    if (lastPongAt < sentAt) {
      console.warn('[relay] 前台探活 3s 无响应，立即重连')
      _reopenSocket()
    }
  }, 3000)
}

function _openSocket() {
  const gen = ++connectGeneration

  isConnected = false
  isPaired = false
  notifyStatus()
  const url = getRelayUrl()

  // Close existing socket safely
  if (socketTask) {
    try { socketTask.close({ fail() {} }) } catch {}
    socketTask = null
  }

  clearTimers()
  // A new socket pairs in onOpen — except under a pair-error pause (opened by
  // the client's own liveness recovery): there the resume timer is what pairs
  // once the pause lifts, so it has to survive
  if (!isStopped()) clearResumeTimer()
  lastPairAt = 0  // fresh socket: its first pair frame must not be debounced away

  socketTask = wx.connectSocket({ url })
  socketOpening = true

  // Per-socket handlers (not global) — prevents handler accumulation
  socketTask.onOpen(() => {
    if (gen !== connectGeneration) return  // Stale handler
    socketOpening = false
    isConnected = true
    notifyStatus()  // 'relay' until the pair reply turns it 'paired'
    lastPongAt = Date.now()
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    // Immediately pair with stored tokens + key (no async E2E keygen delay).
    // Under a pair-error pause nothing goes out — see _connect().
    if (!isStopped()) {
      sendPairFrame(true)
      // Flush any queued pair frames immediately; business requests wait for `paired`
      // so they never race ahead of pairing and hit Relay's 503 Hub offline.
      for (let i = pendingQueue.length - 1; i >= 0; i--) {
        if (pendingQueue[i]?.msg?.type === 'pair') {
          const [{ msg }] = pendingQueue.splice(i, 1)
          try { socketTask.send({ data: JSON.stringify(msg) }) } catch {}
        }
      }
    }
    // Start heartbeat to keep connection alive
    if (pingInterval) clearInterval(pingInterval)
    pingInterval = setInterval(() => {
      if (gen !== connectGeneration) return  // Stale handler
      if (Date.now() - lastPongAt > PONG_TIMEOUT) {
        console.warn('[relay] 链路僵死(' + PONG_TIMEOUT / 1000 + 's 无响应), 强制重连')
        clearTimers()
        isConnected = false
        isPaired = false
        socketOpening = false
        notifyStatus()
        try { socketTask.close({ fail() {} }) } catch {}
        socketTask = null
        scheduleReconnect()
        return
      }
      if (socketTask && isConnected) {
        socketTask.send({ data: JSON.stringify({ type: 'ping' }) })
      }
    }, PING_INTERVAL)
    if (onConnectedCallback) onConnectedCallback()
  })

  socketTask.onMessage((res) => {
    if (gen !== connectGeneration) return  // Stale handler
    lastPongAt = Date.now()  // any inbound frame proves the link is alive
    if (probeTimer) { clearTimeout(probeTimer); probeTimer = null }
    try {
      const msg = JSON.parse(res.data)
      if (msg.type === 'pong') return
      // Auto-save tokens from pairing and flush queued business requests
      if (msg.type === 'paired') {
        isPaired = true
        notifyStatus()
        wx.setStorageSync('client_token', msg.clientToken || '')
        wx.setStorageSync('session_token', msg.sessionToken || '')
        reconnectAttempts = 0  // Reset only on successful pair
        rateLimited = false
        stoppedUntil = 0
        clearResumeTimer()
        flushPendingQueue()
      }
      if (msg.type === 'pair-error') {
        isPaired = false
        notifyStatus()
        const code = msg.code || 'unknown'
        const shouldStop = (code === 'rate_limited' || code === 'invalid_key')
        // Only a rate_limited reply means "rate limited": whatever came before
        // (e.g. the pause ending in hub_offline) is replaced, or the pages keep
        // showing the rate-limit state on top of the real one.
        rateLimited = code === 'rate_limited'
        if (shouldStop) {
          stoppedUntil = code === 'invalid_key' ? Infinity : Date.now() + RATE_LIMIT_RETRY_MS
          if (code === 'invalid_key') {
            wx.removeStorageSync('client_token')
            wx.removeStorageSync('session_token')
            wx.removeStorageSync('relay_key')  // force re-register on next setup
            clearTimers()
            clearResumeTimer()  // a rate-limit resume must not lift this stop
          } else {
            // Keep the heartbeat so a link that dies during the pause is
            // detected, but send no pair frames: one that is answered with
            // rate_limited again would only push the deadline further out.
            if (repairTimer) { clearTimeout(repairTimer); repairTimer = null }
            scheduleResume()
          }
        } else {
          wx.removeStorageSync('client_token')
          wx.removeStorageSync('session_token')
          if (reconnectAttempts < MAX_RECONNECT) {
            isConnected = false
            notifyStatus()
            try { socketTask.close({ fail() {} }) } catch {}
            socketTask = null
            scheduleReconnect()
          } else if (!repairTimer) {
            // Reconnect budget spent: keep this (healthy) socket and retry
            // pairing on it slowly — otherwise the app stays "connected but
            // unpaired" until it is relaunched.
            repairTimer = setTimeout(() => {
              repairTimer = null
              sendPairFrame(true)
            }, REPAIR_INTERVAL)
          }
        }
        if (onEventCallback) onEventCallback(msg)
        return
      }
      if (msg.type === 'phone-action') {
        if (onPhoneActionCallback) onPhoneActionCallback(msg)
        return
      }
      handleRelayMessage(msg)
      if (onEventCallback) onEventCallback(msg)
    } catch {}
  })

  socketTask.onClose(() => {
    if (gen !== connectGeneration) return  // Stale handler
    socketOpening = false
    isConnected = false
    isPaired = false
    notifyStatus()
    clearTimers()
    scheduleReconnect()
  })

  socketTask.onError(() => {
    if (gen !== connectGeneration) return  // Stale handler
    socketOpening = false
    isConnected = false
    isPaired = false
    notifyStatus()
    clearTimers()
    scheduleReconnect()
  })
}

function scheduleReconnect() {
  if (isStopped()) return
  if (reconnectTimer) return
  // Never gives up: a connection-level failure keeps retrying at the capped
  // delay. The budget only decides when PAIRING retries stop re-opening the
  // socket and move to the 20s repair timer — it used to be spent for good,
  // so a socket that died afterwards (screen lock, network switch) was never
  // reopened until a page happened to call connect().
  const delay = RECONNECT_DELAYS[Math.min(reconnectAttempts, RECONNECT_DELAYS.length - 1)]
  if (reconnectAttempts < MAX_RECONNECT) reconnectAttempts++
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    // (never scheduled during a pair-error pause — see the guard above)
    _connect(onEventCallback)
  }, delay)
}

function send(data) {
  const isControl = data && (data.type === 'pair' || data.type === 'ping')
  if (isConnected && socketTask && (isControl || isPaired)) {
    socketTask.send({ data: JSON.stringify(data) })
    return true
  }
  // Queue until paired (or connected for pair frames); stale requests >30s are dropped at flush.
  pendingQueue.push({ msg: data, at: Date.now() })
  if (!isConnected && !socketOpening && !isStopped()) {
    autoConnect(onEventCallback)
  }
  return true
}

// Page "重试": pair again right now. Returns false — and keeps the pause —
// while a pair-error stop is still in effect (rate limit window, invalid key).
function retryPair() {
  if (isStopped()) return false
  rateLimited = false
  if (isConnected && socketTask) sendPairFrame(true)
  else _connect(onEventCallback)
  return true
}

// --- High-level API ---

function pair(token) {
  const clientToken = wx.getStorageSync('client_token') || ''
  const sessionToken = wx.getStorageSync('session_token') || ''
  return send({ type: 'pair', token, clientToken, sessionToken })
}

let requestCounter = 0
const pendingRequests = new Map()
// Coalesce identical in-flight REST requests (same method+path+body) so that
// burst callers share one round-trip. Without this, every debounced reload
// that fires while a previous getMessages is still pending starts a second
// request through the same WS pipe — a recipe for 60s timeouts.
const inflightRest = new Map()

function restRequest(method, path, body, timeoutMs = 20000) {
  // Nothing is paired while a pair-error pause lasts: the frame would only sit
  // in the queue until it times out, so report that now
  if (isStopped()) return Promise.reject(pausedError('Request timeout'))
  // Only coalesce read-only GETs — POSTs may have side effects
  const canCoalesce = (method === 'GET')
  const key = canCoalesce ? `${method} ${path}` : null
  if (key && inflightRest.has(key)) return inflightRest.get(key)

  const requestId = `req_${++requestCounter}_${Date.now()}`
  const promise = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pendingRequests.delete(requestId)
      if (key) inflightRest.delete(key)
      reject(new Error('Request timeout'))
    }, timeoutMs)

    pendingRequests.set(requestId, { resolve, reject, timeout })
    send({ type: 'rest-request', requestId, method, path, body })
  })
  if (key) {
    inflightRest.set(key, promise)
    promise.then(() => { inflightRest.delete(key) }, () => { inflightRest.delete(key) })
  }
  return promise
}

function sendPhoneActionResponse(actionId, accepted, result, error) {
  return send({
    type: 'phone-action-response',
    actionId,
    accepted: !!accepted,
    result: result || null,
    error: error || null,
  })
}

// Handle relay responses
function handleRelayMessage(msg) {
  if (msg.type === 'rest-response' && pendingRequests.has(msg.requestId)) {
    const { resolve, reject, timeout } = pendingRequests.get(msg.requestId)
    clearTimeout(timeout)
    pendingRequests.delete(msg.requestId)
    if (msg.status >= 200 && msg.status < 300) {
      resolve(msg.data)
    } else {
      const errMsg = (typeof msg.data === 'string') ? msg.data : (msg.data?.error || `HTTP ${msg.status}`)
      const err = new Error(errMsg)
      err.status = msg.status
      err.data = msg.data
      // Hub JWT invalid — don't clear relay tokens; connector should re-auth
      reject(err)
    }
  }

  if (msg.type === 'spawn-session-result' && pendingRequests.has(msg.requestId)) {
    const { resolve, reject, timeout } = pendingRequests.get(msg.requestId)
    clearTimeout(timeout)
    pendingRequests.delete(msg.requestId)
    if (msg.success) {
      resolve(msg)
    } else {
      reject(new Error(msg.error || 'Spawn failed'))
    }
  }

  if (msg.type === 'resume-session-result' && pendingRequests.has(msg.requestId)) {
    const { resolve, reject, timeout } = pendingRequests.get(msg.requestId)
    clearTimeout(timeout)
    pendingRequests.delete(msg.requestId)
    if (msg.success) {
      resolve(msg)
    } else {
      reject(new Error(msg.error || 'Resume failed'))
    }
  }

  if (msg.type === 'list-dir-result' && pendingRequests.has(msg.requestId)) {
    const { resolve, reject, timeout } = pendingRequests.get(msg.requestId)
    clearTimeout(timeout)
    pendingRequests.delete(msg.requestId)
    if (msg.error) {
      reject(new Error(msg.error))
    } else {
      resolve(msg)
    }
  }
}

// --- Convenience REST wrappers ---

async function getSessions() {
  return restRequest('GET', '/api/sessions')
}

async function getSession(id) {
  return restRequest('GET', `/api/sessions/${id}`)
}

function getMessages(sessionId, params = {}) {
  const defaults = { limit: 50 }
  const merged = { ...defaults, ...params }
  const qs = Object.entries(merged).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')
  return restRequest('GET', `/api/sessions/${sessionId}/messages?${qs}`)
}

async function sendMessage(sessionId, text, attachments, localId, delivery) {
  // Callers pass their own localId so the optimistic bubble can be matched
  // against the hub's echo (the hub returns localId on the stored message)
  localId = localId || `wx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  // `delivery` is how an agent that takes the choice should take the message
  // while it is answering (SEND_MODES); left out, the agent decides
  const body = delivery ? { text, localId, attachments, delivery } : { text, localId, attachments }
  try {
    return await restRequest('POST', `/api/sessions/${sessionId}/messages`, body)
  } catch (err) {
    // A pair-error pause is deliberate: nothing to heal, nothing to retry
    if (err.paused) throw err
    // Transient reconnect window (503 Hub offline or timeout on stale socket):
    // force-heal once and retry with the same localId (Hub deduplicates by localId).
    const retryable = err && (err.status === 503 || err.message === 'Request timeout')
    if (!retryable) throw err
    // (_reopenSocket never lifts a pair-error pause; the guard keeps a paused
    // link from being rebuilt for nothing)
    if (err.message === 'Request timeout' && !isStopped()) _reopenSocket()
    await new Promise(r => setTimeout(r, 1200))
    return restRequest('POST', `/api/sessions/${sessionId}/messages`, body)
  }
}

// One rest-request is one frame on the socket, so a big file goes in pieces:
// a multi-megabyte frame would hold up every ping and message behind it
const UPLOAD_PIECE_CHARS = 512 * 1024

/**
 * Upload one file (base64). `onProgress(done, total)` reports pieces as the
 * computer acknowledges them; resolves the server's answer for the last piece.
 */
async function uploadFile(sessionId, filename, content, mimeType, onProgress) {
  const path = `/api/sessions/${sessionId}/upload`
  const pieces = Math.ceil(content.length / UPLOAD_PIECE_CHARS)
  if (pieces <= 1) {
    const res = await restRequest('POST', path, { filename, content, mimeType }, 60000)
    if (onProgress) onProgress(1, 1)
    return res
  }
  const uploadId = `up_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
  let res = null
  for (let part = 0; part < pieces; part++) {
    res = await restRequest('POST', path, {
      filename, mimeType, uploadId, part, parts: pieces,
      content: content.substr(part * UPLOAD_PIECE_CHARS, UPLOAD_PIECE_CHARS),
    }, 60000)
    if (onProgress) onProgress(part + 1, pieces)
  }
  return res
}

async function readFile(sessionId, filePath) {
  return restRequest('GET', `/api/sessions/${sessionId}/file?path=${encodeURIComponent(filePath)}`)
}

// One folder / one file on the computer, whichever agent the session belongs
// to — the 电脑文件 page. Both stay inside the home folder and skip hidden files.
async function listComputerDir(dirPath) {
  return restRequest('GET', `/api/fs/list?path=${encodeURIComponent(dirPath || '~')}`)
}

async function readComputerFile(filePath) {
  return restRequest('GET', `/api/fs/read?path=${encodeURIComponent(filePath)}`, undefined, 60000)
}

// Which of these computer paths are files → { files: { path: true | false } }
// `session` lets a relative path ("poster/x.png" from a write_file) be checked
// against that session's working directory, the same rule readFile follows
async function computerFilesExist(filePaths, sessionId) {
  const s = sessionId ? `&session=${encodeURIComponent(sessionId)}` : ''
  return restRequest('GET', `/api/fs/exists?paths=${encodeURIComponent(JSON.stringify(filePaths || []))}${s}`)
}

async function getSessionDetail(sessionId) {
  return restRequest('GET', `/api/sessions/${sessionId}`)
}

async function approvePermission(sessionId, requestId, options = {}) {
  return restRequest('POST', `/api/sessions/${sessionId}/permissions/${requestId}/approve`, options)
}

async function denyPermission(sessionId, requestId) {
  return restRequest('POST', `/api/sessions/${sessionId}/permissions/${requestId}/deny`, {})
}

async function setPermissionMode(sessionId, mode) {
  return restRequest('POST', `/api/sessions/${sessionId}/permission-mode`, { mode })
}

async function abortSession(sessionId) {
  return restRequest('POST', `/api/sessions/${sessionId}/abort`)
}

// A ZCode session's queue. Each goes through the connector to a command
// ZCode takes only against the state of the session as it is right now;
// one it did not take comes back as an error that says why.

/** Deliver one waiting message now: it cuts the answer that is running short. */
async function sendQueuedNow(sessionId, queueItemId) {
  return restRequest('POST', `/api/sessions/${sessionId}/queue/${encodeURIComponent(queueItemId)}/send-now`)
}

/** Let a queue that a stop put on hold run again. */
async function resumeQueue(sessionId) {
  return restRequest('POST', `/api/sessions/${sessionId}/queue/resume`)
}

async function archiveSession(sessionId) {
  return restRequest('POST', `/api/sessions/${sessionId}/archive`)
}

async function deleteSession(sessionId) {
  return restRequest('DELETE', `/api/sessions/${sessionId}`)
}

function resumeSession(sessionId) {
  if (isStopped()) return Promise.reject(pausedError('timeout'))
  return new Promise((resolve, reject) => {
    const requestId = 'resume_' + Date.now()
    const timeout = setTimeout(() => {
      pendingRequests.delete(requestId)
      reject(new Error('timeout'))
    }, 60000)
    pendingRequests.set(requestId, { resolve, reject, timeout })
    send({ type: 'resume-session', requestId, sessionId })
  })
}

function close() {
  clearTimers()
  clearResumeTimer()
  stoppedUntil = Infinity  // intentional close: scheduleReconnect no longer stops on its own
  rateLimited = false
  reconnectAttempts = MAX_RECONNECT
  if (socketTask) {
    socketTask.close({ fail() {} })
    socketTask = null
  }
  isConnected = false
  isPaired = false
  socketOpening = false
  notifyStatus()
}

// Register a new user key via relay POST /register
function registerKey() {
  return new Promise((resolve, reject) => {
    wx.login({
      success: (loginRes) => {
        wx.request({
          url: `${getHttpUrl()}/register`,
          method: 'POST',
          data: { code: loginRes.code },
          success: (res) => {
            if ((res.statusCode === 200 || res.statusCode === 201) && res.data && res.data.key) {
              wx.setStorageSync('relay_key', res.data.key)
              resolve(res.data)
            } else {
              reject(new Error(res.data?.error || `Register failed: ${res.statusCode}`))
            }
          },
          fail: (err) => reject(err),
        })
      },
      fail: (err) => reject(err),
    })
  })
}

// Auto-connect with stored tokens (no QR scan needed)
function autoConnect(onEvent, onConnected) {
  if (onEvent) onEventCallback = onEvent

  const ct = wx.getStorageSync('client_token') || ''
  const st = wx.getStorageSync('session_token') || ''
  const key = wx.getStorageSync('relay_key') || ''
  // Nothing to pair with: never set up, or relay.js wiped the key after
  // invalid_key. Answer "cannot connect" even when a socket is still up (that
  // branch keeps it) — no pair frame can succeed on it, so only setup helps.
  if (!ct && !st && !key) return false

  // Already connected — callbacks updated above, nothing to open
  if (isConnected && socketTask) return true

  // A rate-limit pause may be in effect: pages calling this on load/onShow
  // must not lift it via connect() — re-pairing early while still
  // rate-limited only pushed the deadline out again. The resume timer brings
  // the link back.
  if (isStopped()) return true

  // Pairs in onOpen — no separate pair message needed
  _connect(onEvent, onConnected)
  return true
}

module.exports = {
  getRelayUrl,
  connect,
  forceReconnect,
  ensureAlive,
  send,
  pair,
  close,
  autoConnect,
  registerKey,
  getSessions,
  getSession,
  getMessages,
  sendMessage,
  uploadFile,
  readFile,
  listComputerDir,
  readComputerFile,
  computerFilesExist,
  getSessionDetail,
  approvePermission,
  denyPermission,
  setPermissionMode,
  abortSession,
  sendQueuedNow,
  resumeQueue,
  archiveSession,
  deleteSession,
  resumeSession,
  sendPhoneActionResponse,
  onPhoneAction: (cb) => { onPhoneActionCallback = cb },
  handleRelayMessage,
  isConnected: () => isConnected,
  isReady: () => isConnected && isPaired,
  linkState,
  onStatus(cb) { onStatusCallback = cb || null },
  isRateLimited: () => rateLimited,
  retryPair,
  getHttpUrl,

  // Upload share data to COS via relay server
  async uploadShare(data) {
    // Same base as registerKey() and share-preview: honors a user-configured
    // relay, so self-hosted users don't post conversations to the default one
    const httpUrl = getHttpUrl()
    const key = wx.getStorageSync('relay_key') || ''
    return new Promise((resolve, reject) => {
      wx.request({
        url: `${httpUrl}/share`,
        method: 'POST',
        data: { ...data, key },
        success: (res) => {
          if (res.statusCode === 200 && res.data.id) resolve(res.data)
          else reject(new Error(res.data?.error || 'upload failed'))
        },
        fail: reject,
      })
    })
  },

  // Agents available on the connected computer (older hubs 404 → caller falls
  // back to claude-only via utils/providers.js)
  getProviders() {
    return restRequest('GET', '/api/providers')
  },

  // Spawn a new agent session in a directory (provider: claude/codex/...,
  // omitted → claude for backward compatibility with older connectors).
  // personaId: the role the session starts as, for agents that have roles.
  spawnSession(directory, provider, personaId) {
    if (isStopped()) return Promise.reject(pausedError('timeout'))  // see restRequest
    return new Promise((resolve, reject) => {
      const requestId = 'spawn_' + Date.now()
      const timeout = setTimeout(() => {
        pendingRequests.delete(requestId)
        reject(new Error('timeout'))
      }, 45000)
      pendingRequests.set(requestId, { resolve, reject, timeout })
      send({ type: 'spawn-session', requestId, directory, ...(provider ? { provider } : {}), ...(personaId ? { personaId } : {}) })
    })
  },

  // List directories at a given path
  listDir(dirPath) {
    if (isStopped()) return Promise.reject(pausedError('timeout'))  // see restRequest
    return new Promise((resolve, reject) => {
      const requestId = 'ls_' + Date.now()
      const timeout = setTimeout(() => {
        pendingRequests.delete(requestId)
        reject(new Error('timeout'))
      }, 15000)
      pendingRequests.set(requestId, { resolve, reject, timeout })
      send({ type: 'list-dir', requestId, path: dirPath || '~' })
    })
  },

  /**
   * Ensure user has agreed to the privacy policy before calling privacy-sensitive APIs.
   * Shows a system popup on first call; cached for the session after agreement.
   * Returns a Promise — resolve means authorized, reject means user declined.
   */
  ensurePrivacyAuthorize() {
    return new Promise((resolve, reject) => {
      if (typeof wx.requirePrivacyAuthorize === 'function') {
        wx.requirePrivacyAuthorize({
          success: resolve,
          fail: reject,
        })
      } else {
        // Older base library without privacy API — skip check
        resolve()
      }
    })
  },
}

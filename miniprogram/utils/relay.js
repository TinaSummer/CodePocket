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
let stopped = false        // true when we intentionally stop retrying (rate_limited / invalid_key)
let socketOpening = false  // true between wx.connectSocket and onOpen/onClose/onError
const MAX_RECONNECT = 20
const pendingQueue = []
let onPhoneActionCallback = null
let pingInterval = null
let probeTimer = null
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
  return getRelayUrl().replace('/ws', '').replace('wss://', 'https://').replace('ws://', 'http://')
}

function clearTimers() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
  if (pingInterval) { clearInterval(pingInterval); pingInterval = null }
  if (probeTimer) { clearTimeout(probeTimer); probeTimer = null }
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

function connect(onEvent, onConnected) {
  if (onEvent) onEventCallback = onEvent
  if (onConnected) onConnectedCallback = onConnected
  stopped = false  // user-initiated connect resets the stop flag

  // Already connected — just update callbacks
  if (isConnected && socketTask) {
    if (onConnectedCallback) onConnectedCallback()
    return
  }
  // Handshake already in flight (app.onLaunch connected on cold start) —
  // swap callbacks instead of tearing the socket down and redoing TLS/WS.
  if (socketOpening && socketTask) return
  _openSocket()
}

// Force-close any existing socket and re-establish from scratch.
function forceReconnect(onEvent, onConnected) {
  clearTimers()
  if (socketTask) {
    try { socketTask.close({ fail() {} }) } catch {}
    socketTask = null
  }
  isConnected = false
  isPaired = false
  stopped = false
  socketOpening = false
  connect(onEvent, onConnected)
}

// Called on page onShow(): detect half-dead TCP sockets left over from
// backgrounding WeChat in 3s instead of waiting for a 35s heartbeat timeout.
function ensureAlive(onEvent) {
  if (onEvent) onEventCallback = onEvent
  if (stopped) return
  if (!isConnected || !socketTask) {
    if (!socketOpening) autoConnect(onEventCallback)
    return
  }
  if (Date.now() - lastPongAt < 5000) return
  if (probeTimer) return
  const sentAt = Date.now()
  try { socketTask.send({ data: JSON.stringify({ type: 'ping' }) }) } catch {
    forceReconnect()
    return
  }
  probeTimer = setTimeout(() => {
    probeTimer = null
    if (lastPongAt < sentAt) {
      console.warn('[relay] 前台探活 3s 无响应，立即重连')
      forceReconnect()
    }
  }, 3000)
}

function _openSocket() {
  const gen = ++connectGeneration

  isConnected = false
  isPaired = false
  const url = getRelayUrl()

  // Close existing socket safely
  if (socketTask) {
    try { socketTask.close({ fail() {} }) } catch {}
    socketTask = null
  }

  clearTimers()

  socketTask = wx.connectSocket({ url })
  socketOpening = true

  // Per-socket handlers (not global) — prevents handler accumulation
  socketTask.onOpen(() => {
    if (gen !== connectGeneration) return  // Stale handler
    socketOpening = false
    isConnected = true
    lastPongAt = Date.now()
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    // Immediately pair with stored tokens + key (no async E2E keygen delay)
    const key = wx.getStorageSync('relay_key') || ''
    const ct = wx.getStorageSync('client_token') || ''
    const st = wx.getStorageSync('session_token') || ''
    if (key || ct || st) {
      socketTask.send({ data: JSON.stringify({ type: 'pair', token: '', key, clientToken: ct, sessionToken: st }) })
    }
    // Flush any queued pair frames immediately; business requests wait for `paired`
    // so they never race ahead of pairing and hit Relay's 503 Hub offline.
    for (let i = pendingQueue.length - 1; i >= 0; i--) {
      if (pendingQueue[i]?.msg?.type === 'pair') {
        const [{ msg }] = pendingQueue.splice(i, 1)
        try { socketTask.send({ data: JSON.stringify(msg) }) } catch {}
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
        wx.setStorageSync('client_token', msg.clientToken || '')
        wx.setStorageSync('session_token', msg.sessionToken || '')
        reconnectAttempts = 0  // Reset only on successful pair
        flushPendingQueue()
      }
      if (msg.type === 'pair-error') {
        isPaired = false
        const code = msg.code || 'unknown'
        const shouldStop = (code === 'rate_limited' || code === 'invalid_key')
        if (shouldStop) {
          stopped = true
          if (code === 'invalid_key') {
            wx.removeStorageSync('client_token')
            wx.removeStorageSync('session_token')
            wx.removeStorageSync('relay_key')  // force re-register on next setup
          }
          clearTimers()
        } else {
          wx.removeStorageSync('client_token')
          wx.removeStorageSync('session_token')
          if (reconnectAttempts < MAX_RECONNECT) {
            isConnected = false
            try { socketTask.close({ fail() {} }) } catch {}
            socketTask = null
            scheduleReconnect()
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
    clearTimers()
    scheduleReconnect()
  })

  socketTask.onError(() => {
    if (gen !== connectGeneration) return  // Stale handler
    socketOpening = false
    isConnected = false
    isPaired = false
    clearTimers()
    scheduleReconnect()
  })
}

function scheduleReconnect() {
  if (stopped) return
  if (reconnectAttempts >= MAX_RECONNECT) return
  if (reconnectTimer) return
  const delay = RECONNECT_DELAYS[Math.min(reconnectAttempts, RECONNECT_DELAYS.length - 1)]
  reconnectAttempts++
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    connect(onEventCallback)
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
  if (!isConnected && !socketOpening && !stopped) {
    autoConnect(onEventCallback)
  }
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

async function sendMessage(sessionId, text, attachments) {
  const localId = `wx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  try {
    return await restRequest('POST', `/api/sessions/${sessionId}/messages`, { text, localId, attachments })
  } catch (err) {
    // Transient reconnect window (503 Hub offline or timeout on stale socket):
    // force-heal once and retry with the same localId (Hub deduplicates by localId).
    const retryable = err && (err.status === 503 || err.message === 'Request timeout')
    if (!retryable) throw err
    if (err.message === 'Request timeout') forceReconnect()
    await new Promise(r => setTimeout(r, 1200))
    return restRequest('POST', `/api/sessions/${sessionId}/messages`, { text, localId, attachments })
  }
}

async function uploadFile(sessionId, filename, content, mimeType) {
  return restRequest('POST', `/api/sessions/${sessionId}/upload`, { filename, content, mimeType }, 60000)
}

async function readFile(sessionId, filePath) {
  return restRequest('GET', `/api/sessions/${sessionId}/file?path=${encodeURIComponent(filePath)}`)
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

async function archiveSession(sessionId) {
  return restRequest('POST', `/api/sessions/${sessionId}/archive`)
}

async function deleteSession(sessionId) {
  return restRequest('DELETE', `/api/sessions/${sessionId}`)
}

function resumeSession(sessionId) {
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
  reconnectAttempts = MAX_RECONNECT
  if (socketTask) {
    socketTask.close({ fail() {} })
    socketTask = null
  }
  isConnected = false
  isPaired = false
  socketOpening = false
}

// Register a new user key via relay POST /register
function registerKey() {
  return new Promise((resolve, reject) => {
    wx.login({
      success: (loginRes) => {
        const url = getRelayUrl().replace('wss://', 'https://').replace('ws://', 'http://').replace(/\/ws$/, '')
        wx.request({
          url: `${url}/register`,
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
  // Already connected — just update callback
  if (isConnected && socketTask) {
    if (onEvent) onEventCallback = onEvent
    return true
  }

  // Check stored tokens or key
  const ct = wx.getStorageSync('client_token') || ''
  const st = wx.getStorageSync('session_token') || ''
  const key = wx.getStorageSync('relay_key') || ''
  if (!ct && !st && !key) return false

  // connect() handles pairing in onOpen — no separate pair message needed
  connect(onEvent, onConnected)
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
  getSessionDetail,
  approvePermission,
  denyPermission,
  setPermissionMode,
  abortSession,
  archiveSession,
  deleteSession,
  resumeSession,
  sendPhoneActionResponse,
  onPhoneAction: (cb) => { onPhoneActionCallback = cb },
  handleRelayMessage,
  isConnected: () => isConnected,
  isReady: () => isConnected && isPaired,
  getHttpUrl,

  // Upload share data to COS via relay server
  async uploadShare(data) {
    const httpUrl = RELAY_URL.replace('/ws', '').replace('wss://', 'https://').replace('ws://', 'http://')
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
  // omitted → claude for backward compatibility with older connectors)
  spawnSession(directory, provider) {
    return new Promise((resolve, reject) => {
      const requestId = 'spawn_' + Date.now()
      const timeout = setTimeout(() => {
        pendingRequests.delete(requestId)
        reject(new Error('timeout'))
      }, 45000)
      pendingRequests.set(requestId, { resolve, reject, timeout })
      send({ type: 'spawn-session', requestId, directory, ...(provider ? { provider } : {}) })
    })
  },

  // List directories at a given path
  listDir(dirPath) {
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

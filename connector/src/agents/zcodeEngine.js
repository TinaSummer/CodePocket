/**
 * ZCode engine reader — history/messages via the embedded CLI engine
 * (`ZCode.app/Contents/Resources/glm/zcode.cjs app-server`, "ZCode Protocol").
 *
 * Read path verified working (list/resume/messages all fine while the desktop
 * app runs; model CALLS hit 401 in our standalone process, so sending stays
 * on the ws2 relay — this module is read-only by design).
 *
 * Engine sessions share ~/.zcode storage with the desktop app — session IDs
 * are the same sess_* records.
 */
const { spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const ENGINE_CANDIDATES = [
  '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
]
const BUILTIN_CFG = '/Applications/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json'

function findEngine() {
  if (process.env.CODEPOCKET_ZCODE_ENGINE) return process.env.CODEPOCKET_ZCODE_ENGINE
  for (const p of ENGINE_CANDIDATES) {
    try { if (fs.existsSync(p)) return p } catch {}
  }
  return null
}

// ── single shared engine process ──

let proc = null
let stdoutBuf = ''
let nextId = 1
const pending = new Map()
let storageReady = false
let readyWaiters = []
let starting = null
let lastActivity = 0

function ensureEngine() {
  if (proc && storageReady) return Promise.resolve()
  if (starting) return starting
  starting = (async () => {
    const engine = findEngine()
    if (!engine) throw new Error('未找到 ZCode 引擎（需要安装 ZCode 桌面端）')
    if (!fs.existsSync(BUILTIN_CFG)) throw new Error('未找到 ZCode 内置 provider 配置')

    const child = proc = spawn('node', [engine, 'app-server'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: BUILTIN_CFG },
      cwd: path.join(os.homedir(), 'work') || os.homedir(),
    })
    storageReady = false
    child.stdout.on('data', (c) => {
      stdoutBuf += c
      let nl
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim()
        stdoutBuf = stdoutBuf.slice(nl + 1)
        if (!line) continue
        let m
        try { m = JSON.parse(line) } catch { continue }
        handleMessage(m)
      }
    })
    child.on('exit', () => {
      proc = null
      storageReady = false
      starting = null
      for (const cb of pending.values()) cb.reject(new Error('ZCode 引擎已退出'))
      pending.clear()
    })
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ZCode 引擎启动超时')), 30000)
      readyWaiters.push(() => { clearTimeout(timer); resolve() })
    })
    starting = null
  })()
  return starting
}

function handleMessage(m) {
  if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) {
    const cb = pending.get(m.id)
    if (cb) {
      pending.delete(m.id)
      m.error ? cb.reject(Object.assign(new Error((m.error.data && m.error.data.message) || m.error.message || 'ZCode 引擎错误'), m.error.data || {})) : cb.resolve(m.result)
    }
    return
  }
  if (m.method) {
    const p = m.params || {}
    if (m.method === 'startup/storageState' && (p.phase === 'ready' || p.phase === 'succeeded' || p.phase === 'open')) {
      storageReady = true
      const waiters = readyWaiters; readyWaiters = []
      for (const w of waiters) w()
    }
    // server→client requests: use the official compatibility fallback for
    // runtime preferences (-32601 triggers engine-side defaults); ack others empty.
    if (m.id !== undefined) {
      const isPrefs = m.method.includes('RuntimePreferences')
      send({ id: m.id, error: isPrefs ? { code: -32601, message: 'compat fallback' } : undefined, ...(isPrefs ? {} : { result: {} }) })
    }
  }
}

function send(obj) {
  if (!proc) throw new Error('ZCode 引擎未运行')
  proc.stdin.write(JSON.stringify(obj) + '\n')
}

function req(method, params, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const id = nextId++
    const t = setTimeout(() => { pending.delete(id); reject(new Error(`ZCode 引擎请求超时: ${method}`)) }, timeoutMs)
    pending.set(id, { resolve: v => { clearTimeout(t); resolve(v) }, reject: e => { clearTimeout(t); reject(e) } })
    send({ id, method, params: params || {} })
  })
}

// ── public read API ──

async function listSessions(limit = 60) {
  await ensureEngine()
  lastActivity = Date.now()
  const r = await req('session/list', { limit })
  return (r && r.sessions) || []
}

async function readMessages(sessionId, limit = 100) {
  await ensureEngine()
  lastActivity = Date.now()
  // resume activates the runtime AND its response carries the full message list
  // (verified shape: { messages: [...] }); session/messages also works once active
  try {
    const rs = await req('session/resume', { sessionId }, 30000)
    const fromResume = rs && rs.messages
    if (Array.isArray(fromResume) && fromResume.length) return normalizeMessages(fromResume)
  } catch (e) { /* fall through */ }
  try {
    const r = await req('session/messages', { sessionId, limit })
    return normalizeMessages(r && r.messages)
  } catch (e) {
    return { messages: [], page: { hasMore: false, nextBeforeSeq: null }, error: e.message }
  }
}

// ── normalization: engine messages → hub envelope (miniprogram parser format) ──

function normalizeMessages(raw) {
  const messages = []
  for (const m of raw || []) {
    const hub = normalizeOne(m)
    if (hub) messages.push(hub)
  }
  return { messages, page: { hasMore: false, nextBeforeSeq: null } }
}

function envelope(id, createdAt, role, blocks) {
  // Hub ground truth (verified): user content = {type:'text', text, attachments}
  const userText = role === 'user' ? blocks.filter(b => b.type === 'text').map(b => b.text).join('\n') : ''
  return {
    id, createdAt: createdAt || Date.now(), invokedAt: createdAt || null, status: 'completed',
    content: {
      role,
      content: role === 'user'
        ? { type: 'text', text: userText, attachments: [] }
        : { type: 'output', data: { type: 'assistant', message: { content: blocks } } },
    },
  }
}

/**
 * Engine message shape (verified): { info: { role: 'user'|'assistant', messageId,
 * finish?, model?... }, parts: [{ type: 'text'|'reasoning'|'step-start'|'step-finish',
 * text?, metadata?, synthetic? }] }
 * Map to Anthropic-ish blocks the miniprogram already renders.
 */
function normalizeOne(m) {
  if (!m || typeof m !== 'object') return null
  const info = m.info || {}
  const parts = Array.isArray(m.parts) ? m.parts : []
  const id = info.messageId || m.messageId || `zm_${Date.now()}_${messages_counter++}`
  const role = info.role === 'user' ? 'user' : 'agent'

  if (role === 'user') {
    const text = parts.filter(p => p && !p.synthetic && typeof p.text === 'string' && p.text.trim()).map(p => p.text).join('\n')
    if (!text) return null
    return envelope(id, undefined, 'user', [{ type: 'text', text }])
  }

  const blocks = []
  for (const p of parts) {
    if (!p || typeof p.text !== 'string' || !p.text.trim()) continue
    if (p.type === 'reasoning') blocks.push({ type: 'thinking', text: p.text })
    else if (p.type === 'text') blocks.push({ type: 'text', text: p.text })
    // step-start / step-finish / metadata-only parts carry no display text
  }
  if (!blocks.length) return null
  return envelope(id, undefined, 'agent', blocks)
}
let messages_counter = 0

module.exports = { findEngine, listSessions, readMessages }

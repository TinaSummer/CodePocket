/**
 * Codex live control via `codex app-server` (JSON-RPC 2.0 over stdio).
 *
 * One child process per active session, mirroring the hub's per-session claude
 * process model. Message RENDERING never goes through this module — the
 * miniprogram reads rollout files (verified format) via codexRollout; this
 * module is control-plane only: spawn/resume, turn/start, turn/interrupt and
 * approval decisions.
 *
 * Protocol method names follow the codex app-server surface as implemented by
 * the cankao reference (initialize / thread/start / thread/resume / thread/read /
 * turn/start / turn/interrupt; approvals arrive as server→client requests and
 * are answered with client.respond(id, {decision})). Requires a codex CLI on
 * the machine — without it every entry point fails with an install hint.
 */
const { spawn } = require('child_process')
const crypto = require('crypto')

const { findCodexBin } = require('./registry')

const LIVE_CAPS = {
  send: true, stop: true, resume: true, approve: true, question: false,
  // Files are written to the inbox and named in the message (uploads.js)
  attachments: true, permissionMode: false, queue: false, compact: false,
  share: true, spawn: false,
}

const INIT_TIMEOUT = 20000
const RPC_TIMEOUT = 30000
const POLL_INTERVAL = 1500

// sessionId('codex:<raw>') → live state
const live = new Map()
// nativeRequestId → { sessionId, kind, tool, arguments }
const pending = new Map()

let notify = () => {}   // wired by connector: broadcast SSE session-updated
function onSessionEvent(cb) { notify = cb }

function state(rawId) {
  if (!live.has(rawId)) {
    live.set(rawId, {
      proc: null, nextId: 1, callbacks: new Map(),
      threadId: null, turnId: null, cwd: '', active: false, updatedAt: Date.now(),
      pendingCount: 0, poller: null, starting: null,
    })
  }
  return live.get(rawId)
}

// ── JSON-RPC stdio transport ──

function rpc(st, method, params, timeout = RPC_TIMEOUT) {
  return new Promise((resolve, reject) => {
    if (!st.proc || st.proc.exitCode !== null) return reject(new Error('Codex app-server 已退出'))
    const id = st.nextId++
    const timer = setTimeout(() => {
      st.callbacks.delete(id)
      reject(new Error('Codex 请求超时'))
    }, timeout)
    st.callbacks.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v) },
                           reject: (e) => { clearTimeout(timer); reject(e) } })
    write(st, { id, method, params: params || {} })
  })
}

function write(st, msg) {
  try { st.proc.stdin.write(JSON.stringify(msg) + '\n') }
  catch (e) { throw new Error('Codex app-server 连接已断开') }
}

function respond(st, requestId, result) {
  write(st, { id: requestId, result })
}

/**
 * Forget everything tied to a session's app-server: in-flight requests,
 * approvals, the activity poller. From here on its output and exit are ignored.
 */
function release(st) {
  for (const cb of st.callbacks.values()) cb.reject(new Error('Codex app-server 已退出'))
  st.callbacks.clear()
  st.proc = null
  st.active = false
  st.pendingCount = 0
  // Approvals die with the process that raised them — drop them, or the phone
  // keeps showing cards that can never be submitted
  if (st.threadId) dropPending('codex:' + st.threadId)
  if (st.poller) { clearInterval(st.poller); st.poller = null }
}

/**
 * Kill the session's app-server and forget everything tied to it. Only `proc`
 * is touched, and only while it is still the session's process.
 */
function killProc(st, proc = st.proc) {
  if (!proc || st.proc !== proc) return
  release(st)
  try { proc.kill() } catch {}
}

/** Forget every unanswered approval raised for a session. */
function dropPending(sessionId) {
  for (const [reqId, p] of pending) if (p.sessionId === sessionId) pending.delete(reqId)
}

function startServer(st) {
  return new Promise((resolve, reject) => {
    const bin = findCodexBin()
    if (!bin) return reject(new Error('未找到 codex CLI，请先安装: npm i -g @openai/codex'))
    // npm installs codex as a .cmd shim on Windows; spawning one needs a shell
    const proc = spawn(bin, ['app-server'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env },
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin),
    })
    st.proc = proc
    let buf = ''
    proc.stdout.on('data', (chunk) => {
      // Output of a process that was already replaced belongs to nobody
      if (st.proc !== proc) return
      buf += chunk.toString('utf8')
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        handleServerMessage(st, msg)
      }
    })
    // A replaced process (its startup failed and it was killed) reports its
    // exit later — that must not take its successor down
    proc.on('exit', () => {
      if (st.proc !== proc) return
      release(st)
      notify()
    })
    proc.on('error', (err) => {
      // Spawn failures land here; left unhandled, this event kills the connector
      if (st.proc === proc) { release(st); notify() }
      reject(new Error(`无法启动 codex app-server: ${err.message}`))
    })

    rpc(st, 'initialize', {
      // clientInfo.name becomes the session originator — matching the TUI's
      // own value ("codex_cli_rs") makes phone-created sessions appear in the
      // terminal's /resume picker. Override-able via env for debugging.
      clientInfo: { name: process.env.CODEPOCKET_CODEX_ORIGINATOR || 'codex_cli_rs', version: '1' },
      capabilities: { experimentalApi: true },
    }, INIT_TIMEOUT)
      .then((info) => {
        write(st, { method: 'initialized', params: {} })
        resolve(info)
      })
      .catch((e) => {
        // Don't leave a half-initialized app-server behind
        killProc(st, proc)
        reject(e)
      })
  })
}

function handleServerMessage(st, msg) {
  if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
    const cb = st.callbacks.get(msg.id)
    if (cb) {
      st.callbacks.delete(msg.id)
      if (msg.error) cb.reject(new Error(msg.error.message || 'Codex 请求失败'))
      else cb.resolve(msg.result)
    }
    return
  }
  // Server→client request: approvals / user input.
  if (msg.id !== undefined && msg.method) {
    const kind = approvalKind(msg.method)
    if (kind) {
      const p = msg.params || {}
      pending.set(String(msg.id), {
        sessionId: 'codex:' + st.threadId,
        nativeId: msg.id,
        kind,
        tool: kind === 'command' ? 'shell' : (kind === 'file' ? 'apply_patch' : 'permissions'),
        arguments: summarizeRequest(kind, p),
        // Verified enum (cankao + 0.171): accept / decline / cancel (+accept_once)
        availableDecisions: Array.isArray(p.availableDecisions) ? p.availableDecisions : null,
      })
      st.pendingCount = countPending('codex:' + st.threadId)
      st.active = true
      notify()
    } else {
      // Unknown server request — decline explicitly so the turn doesn't hang forever
      try { write(st, { id: msg.id, error: { code: -32601, message: 'codepocket: unsupported request' } }) } catch {}
    }
    return
  }
  // Notifications: thread/status/changed is the authoritative activity signal
  // (verified 0.171: params {threadId, status:{type:'active'|'idle'|...}}).
  if (msg.method === 'thread/status/changed') {
    const p = msg.params || {}
    if (p.threadId && p.threadId === st.threadId) {
      st.active = !!(p.status && p.status.type === 'active')
      st.updatedAt = Date.now()
      notify()
    }
    return
  }
  // Other notifications (item updates etc.) — rendering reads rollout files,
  // only refresh activity state occasionally via the poller
  if (msg.method && st.threadId) {
    st.updatedAt = Date.now()
  }
}

function approvalKind(method) {
  if (typeof method !== 'string') return null
  if (method.includes('commandExecution') && method.includes('requestApproval')) return 'command'
  if (method.includes('fileChange') && method.includes('requestApproval')) return 'file'
  if (method.includes('permissions') && method.includes('requestApproval')) return 'permission'
  return null
}

function summarizeRequest(kind, p) {
  try {
    if (kind === 'command' && typeof (p.command || (p.item && p.item.command)) === 'string') {
      return p.command || p.item.command
    }
    if (kind === 'file' && Array.isArray(p.changes || (p.item && p.item.changes))) {
      const changes = p.changes || p.item.changes
      return changes.map(c => c.path || c.file || '').filter(Boolean).join(', ') || '文件修改'
    }
    return JSON.stringify(p).slice(0, 400)
  } catch { return '' }
}

// ── Status polling (rendering stays on rollout files) ──

/**
 * Verified against codex 0.171: thread/read WITHOUT includeTurns returns
 * thread.status = {type: 'active'|'idle'|'notLoaded'|...}. The includeTurns
 * form is deprecated (deprecationNotice) in favor of thread/turns/list.
 */
async function refresh(st) {
  if (!st.proc || !st.threadId) return
  try {
    const result = await rpc(st, 'thread/read', { threadId: st.threadId }, 10000)
    st.updatedAt = Date.now()
    const type = result && result.thread && result.thread.status && result.thread.status.type
    const isActive = type === 'active'
    // Notify ONLY on actual state transitions — the poller runs every 1.5s and
    // unconditional notify() floods the phone with session-updated SSE events
    // (observed: WeChat service-thread timeout under the reload storm).
    if (isActive !== st.active) {
      st.active = isActive
      if (!isActive && st.poller) { clearInterval(st.poller); st.poller = null }
      notify()
    } else if (isActive) {
      // Live updates DURING a turn (rollout is appended incrementally) — the
      // daemon broadcast is throttled to 3s and pages debounce, so poll-rate
      // notify is safe; idle stays silent (no storms).
      notify()
    }
  } catch { /* transient read failure — keep last known state */ }
}

function ensurePolling(st) {
  if (st.poller) return
  st.poller = setInterval(() => {
    const s = live.get(st.threadId)
    if (!s || !s.proc) { clearInterval(st.poller); st.poller = null; return }
    refresh(s)
  }, POLL_INTERVAL)
}

// ── Public API (sessionId = 'codex:<threadId>') ──

async function spawnSession(dir) {
  // Temp state — keyed in `live` only after thread/start returns the id
  const st = {
    proc: null, nextId: 1, callbacks: new Map(),
    threadId: null, turnId: null, cwd: dir, active: false, updatedAt: Date.now(),
    pendingCount: 0, poller: null,
  }
  await startServer(st)
  let threadId
  try {
    const result = await rpc(st, 'thread/start', { cwd: dir })
    // 0.171 shape: { thread: { id, ... }, sessionId, cwd, ... }
    threadId = result && result.thread && (result.thread.id || result.thread.threadId)
  } catch (e) {
    killProc(st)  // never registered in `live`, so nothing else would reap it
    throw e
  }
  if (!threadId) {
    killProc(st)
    throw new Error('Codex thread/start 未返回 threadId')
  }
  st.threadId = threadId
  live.set(threadId, st)
  return 'codex:' + threadId
}

async function ensureLive(sessionId) {
  const threadId = String(sessionId).slice('codex:'.length)
  let st = live.get(threadId)
  // Cold resume under way: wait for it. st.proc is set as soon as the process
  // is spawned, so without this a second caller would send turn/start to an
  // app-server that has not finished initializing / resuming the thread.
  if (st && st.starting) return st.starting
  if (st && st.proc) return st
  // Cold resume: CLI installed → spawn + thread/resume the same conversation
  st = state(threadId)
  st.threadId = threadId
  const starting = st.starting = (async () => {
    await startServer(st)
    try {
      await rpc(st, 'thread/resume', { threadId })
    } catch (e) {
      // Tear the process down so the next send retries the resume from scratch
      killProc(st)
      throw e
    }
    return st
  })()
  try {
    return await starting
  } finally {
    if (st.starting === starting) st.starting = null
  }
}

async function resumeSession(sessionId) {
  await ensureLive(sessionId)
  return sessionId
}

async function sendMessage(sessionId, text) {
  const st = await ensureLive(sessionId)
  if (st.active) throw new Error('当前 Codex 任务仍在进行，请先停止或等待完成')
  // Verified 0.171: result = {turn: {id, status: 'inProgress', ...}}
  const result = await rpc(st, 'turn/start', {
    threadId: st.threadId,
    input: [{ type: 'text', text }],
    clientUserMessageId: crypto.randomUUID(),
  })
  st.turnId = (result && result.turn && result.turn.id) || st.turnId || null
  st.active = true
  st.updatedAt = Date.now()
  ensurePolling(st)
  refresh(st)
  return result
}

async function stop(sessionId) {
  const threadId = String(sessionId).slice('codex:'.length)
  const st = live.get(threadId)
  if (!st || !st.proc) throw new Error('该 Codex 会话未在运行')
  let turnId = st.turnId || null
  if (!turnId) {
    // Fallback: newest inProgress turn via the non-deprecated paging call
    try {
      const result = await rpc(st, 'thread/turns/list', { threadId, limit: 20 }, 10000)
      const turns = (result && Array.isArray(result.data)) ? result.data : []
      const activeTurn = turns.find(t => t && t.status === 'inProgress')
      turnId = activeTurn && activeTurn.id
    } catch {}
  }
  if (!turnId) { st.active = false; notify(); return { stopped: false, reason: '没有进行中的任务' } }
  await rpc(st, 'turn/interrupt', { threadId, turnId })
  st.active = false
  refresh(st)
  return { stopped: true }
}

function pendingRequests(sessionId) {
  const out = {}
  for (const [reqId, p] of pending) {
    if (p.sessionId === sessionId) out[reqId] = { tool: p.tool, arguments: p.arguments, kind: p.kind }
  }
  return out
}

function countPending(sessionId) {
  let n = 0
  for (const p of pending.values()) if (p.sessionId === sessionId) n++
  return n
}

async function approve(sessionId, reqId, decision) {
  const p = pending.get(reqId)
  if (!p || p.sessionId !== sessionId) throw new Error('该审批请求已不存在')
  pending.delete(reqId)
  const threadId = String(sessionId).slice('codex:'.length)
  const st = live.get(threadId)
  if (!st || !st.proc) throw new Error('Codex app-server 已断开，无法提交审批')
  // Native enum is accept/decline(/cancel, accept_once). Map the phone's
  // approve/deny onto it, honoring availableDecisions when the server sent it.
  let native
  if (decision === 'denied') native = 'decline'
  else native = 'accept'
  if (p.availableDecisions && p.availableDecisions.length && !p.availableDecisions.includes(native)) {
    const alt = decision === 'denied' ? 'cancel' : 'accept_once'
    if (p.availableDecisions.includes(alt)) native = alt
  }
  respond(st, p.nativeId, { decision: native })
  st.pendingCount = countPending(sessionId)
  notify()
  return { submitted: true, decision: native }
}

/** Live-enrichment for codexRollout.sessionRows/sessionDetail. */
function liveInfo(rawId) {
  const st = live.get(rawId)
  if (!st) return null
  const sessionId = 'codex:' + rawId
  return { active: st.active, pendingCount: countPending(sessionId), caps: LIVE_CAPS, updatedAt: st.updatedAt }
}

function liveInfoMap() {
  const out = {}
  for (const key of live.keys()) out[key] = liveInfo(key)
  return out
}

function isLiveCapable() { return !!findCodexBin() }

/** Caps reported for discovered (non-live) sessions: read-only, or resumable when CLI exists. */
function discoveredCaps() {
  if (!isLiveCapable()) return null   // → codexRollout.READONLY_CAPS
  return { ...LIVE_CAPS, stop: false }  // can send/resume/approve, but no stop until a live turn
}

module.exports = {
  LIVE_CAPS,
  onSessionEvent,
  spawnSession,
  resumeSession,
  sendMessage,
  stop,
  approve,
  pendingRequests,
  liveInfo,
  liveInfoMap,
  discoveredCaps,
  isLiveCapable,
}

/**
 * Agent router — single interception surface between the relay pipe and the
 * hub binary. Session IDs are namespaced: 'codex:<threadId>' / 'zcode:<taskId>'.
 * Anything without a known prefix falls through to the hub (claude) unchanged.
 *
 * Rendering paths (list/detail/messages) read local files (verified formats);
 * control paths (send/stop/approve) go through codexLive and require the
 * codex CLI on the machine — honest errors otherwise.
 */
const rollout = require('./codexRollout')
const live = require('./codexLive')
const zcode = require('./zcodeIndex')
const zcodeLive = require('./zcodeLive')
const zcodeEngine = require('./zcodeEngine')
const zcodeStore = require('./zcodeStore')
const registry = require('./registry')

function ok(data) { return { status: 200, data } }
function err(status, message) { return { status, data: { error: message } } }
/** Non-negative integer query param, or null when absent/invalid. */
function intParam(v) {
  if (v === undefined || v === '') return null
  const n = Number(v)
  return Number.isInteger(n) && n >= 0 ? n : null
}

function providers() {
  return registry.listProviders()
}

/** Agent-side session rows (codex + zcode) for merging into GET /api/sessions. */
function agentSessions() {
  const discovered = live.discoveredCaps()   // null without codex CLI
  const rows = rollout.sessionRows(_liveMapWithDiscovered(discovered))
  const zRows = zcode.listSessions().map(r => ({
    ...r,
    // 发送/新建能力取决于 ws2 中继是否已连接（连接会占用官方手机端位）
    capabilities: zcodeLive.isReady() ? zcodeLive.LIVE_CAPS : { ...zcode.READONLY_CAPS, resume: true, share: true, spawn: true },
  }))
  return rows.concat(zRows)
}

function _liveMapWithDiscovered(discoveredCaps) {
  const map = live.liveInfoMap() || {}
  if (discoveredCaps) {
    // With the CLI installed, discovered (non-live) codex sessions become
    // resumable-by-sending; live sessions keep LIVE_CAPS via liveInfo.
    for (const row of rollout.listSessions()) {
      if (!map[row.id]) map[row.id] = { active: false, pendingCount: 0, caps: discoveredCaps, updatedAt: row.updatedAt }
    }
  }
  return map
}

function mergeSessionLists(hubData) {
  const hubSessions = (hubData && Array.isArray(hubData.sessions)) ? hubData.sessions : []
  const merged = hubSessions.concat(agentSessions())
  merged.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  return { ...hubData, sessions: merged }
}

function _codexDetail(sessionId) {
  const info = live.liveInfo(String(sessionId).slice('codex:'.length))
  const pending = live.pendingRequests(sessionId)
  const caps = info ? info.caps : (live.discoveredCaps() || rollout.READONLY_CAPS)
  const detail = rollout.sessionDetail(sessionId, {
    active: info ? info.active : false,
    pending,
    caps,
    updatedAt: info ? info.updatedAt : undefined,
  })
  return detail
}

function zcodeDetail(sessionId) {
  const detail = zcode.sessionDetail(sessionId)
  if (detail.session) {
    detail.session.capabilities = zcodeLive.isReady() ? zcodeLive.LIVE_CAPS : { ...zcode.READONLY_CAPS, resume: true, share: true, spawn: true }
  }
  return detail
}

/**
 * Merge the live streaming overlay into a store snapshot for GET messages:
 * while a turn is in flight the desktop store only holds committed parts, so
 * we drop partial post-user rows and append the overlay's live blocks. When
 * the store catches up (turn fully committed) the overlay self-expires and
 * the snapshot passes through unchanged.
 */
function applyStreamOverlay(sessionId, result) {
  try {
    if (!result || !Array.isArray(result.messages)) return result
    const overlay = zcodeLive.peekStreamOverlay(sessionId)
    if (!overlay) return result
    const messages = result.messages
    let lastUserIdx = -1
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].content && messages[i].content.role === 'user') { lastUserIdx = i; break }
    }
    const base = lastUserIdx >= 0 ? messages.slice(0, lastUserIdx + 1) : messages
    const out = base.concat([{
      id: overlay.id,
      createdAt: overlay.updatedAt,
      invokedAt: overlay.updatedAt,
      status: 'streaming',
      content: {
        role: 'agent',
        content: { type: 'output', data: { type: 'assistant', message: { content: overlay.blocks } } },
      },
    }])
    return { ...result, messages: out }
  } catch { return result }
}

/**
 * Handle an agent-namespaced REST call. Returns {status, data} or null when
 * the path belongs to the hub. `p` is the request path without query string,
 * `query` its parsed parameters ({} when absent).
 */
function handleRest(method, p, body, query = {}) {
  if (p === '/api/providers') {
    if (method !== 'GET') return err(405, 'method not allowed')
    return ok(providers())
  }

  const m = /^\/api\/sessions\/([^/]+)(\/.*)?$/.exec(p)
  if (!m) return null
  const id = decodeURIComponent(m[1])
  const action = (m[2] || '').replace(/^\//, '').split('?')[0]

  if (rollout.isCodexSession(id)) {
    switch (action) {
      case '': return method === 'GET' ? ok(_codexDetail(id)) : err(405, 'method not allowed')
      case 'messages':
        if (method === 'GET') return ok(rollout.readMessages(id))
        if (method === 'POST') {
          const text = body && body.text
          if (!text || typeof text !== 'string') return err(400, 'text is required')
          return live.sendMessage(id, text)
            .then(() => ok({ ok: true }))
            .catch(e => err(502, e.message))
        }
        return err(405, 'method not allowed')
      case 'abort':
        return live.stop(id)
          .then(r => ok(r))
          .catch(e => err(502, e.message))
      case 'archive':
        return err(400, 'Codex 会话保存在 ~/.codex，暂不支持归档')
      default:
        break
    }
    const perm = /^permissions\/([^/]+)\/(approve|deny)$/.exec(action)
    if (perm) {
      const decision = perm[2] === 'approve' ? 'approved' : 'denied'
      return live.approve(id, perm[1], decision)
        .then(() => ok({ ok: true }))
        .catch(e => err(502, e.message))
    }
    const unsupported = ['permission-mode', 'upload', 'file', 'resume', 'compact']
    if (unsupported.includes(action)) {
      return err(400, `Codex 会话暂不支持该操作: ${action}`)
    }
    return err(404, 'not found')
  }

  if (zcode.isZcodeSession(id)) {
    switch (action) {
      case '': return method === 'GET' ? ok(zcodeDetail(id)) : err(405, 'method not allowed')
      case 'messages':
        if (method === 'GET') {
          // Primary: direct read-only SQLite (no runtime conflicts, works while
          // the desktop app holds the session). Fallback: engine; then notice.
          const beforeSeq = intParam(query.beforeSeq)
          const fromStore = zcodeStore.available() ? zcodeStore.readMessages(id, intParam(query.limit), beforeSeq) : null
          // The live overlay belongs to the newest page — older pages are settled history
          if (fromStore) return ok(beforeSeq === null ? applyStreamOverlay(id, fromStore) : fromStore)
          return zcodeEngine.readMessages(id)
            .then(r => (r.error ? Promise.reject(new Error(r.error)) : r))
            .then(r => ok(applyStreamOverlay(id, r)))
            .catch(() => ok(zcode.readMessages(id)))
        }
        if (method === 'POST') {
          const text = body && body.text
          if (!text || typeof text !== 'string') return err(400, 'text is required')
          return zcodeLive.sendMessage(id, text)
            .then(r => ok(r))
            .catch(e => err(502, e.message))
        }
        return err(405, 'method not allowed')
      case 'permission-mode':
        // Old miniprogram versions send this automatically — no-op success
        // keeps them quiet; ZCode permission mode is desktop-owned.
        return method === 'POST' ? ok({ ok: true }) : err(405, 'method not allowed')
      default:
        return err(400, '该操作暂不支持 ZCode 会话（引擎读 + 中继发之外的能力开发中）')
    }
  }

  return null   // hub session — caller proxies unchanged
}

/** spawn-session routing; returns a promise of {sessionId} or throws. */
async function spawn(provider, dir) {
  if (provider === 'codex') return live.spawnSession(dir)
  if (provider === 'zcode') return zcodeLive.createSession()
  throw new Error(`agent ${provider} 暂不支持从手机创建会话`)
}

/** Wire the live adapter's change notifications into the SSE broadcast. */
function onSessionEvent(cb) { live.onSessionEvent(cb) }

module.exports = {
  providers,
  agentSessions,
  mergeSessionLists,
  handleRest,
  spawn,
  onSessionEvent,
}

/**
 * Agent router — single interception surface between the relay pipe and the
 * hub binary. Session IDs are namespaced: 'codex:<threadId>' / 'zcode:<taskId>' /
 * 'deva:<sessionId>'. Anything without a known prefix falls through to the hub
 * (claude) unchanged.
 *
 * Rendering paths (list/detail/messages) read local files (verified formats);
 * control paths (send/stop/approve) go through the live adapters — codexLive
 * (codex app-server), zcodeLive (ZCode's remote relay), devaLive (Deva's phone
 * channel) — and fail with honest errors when the desktop side is not there.
 */
const rollout = require('./codexRollout')
const live = require('./codexLive')
const zcode = require('./zcodeIndex')
const zcodeLive = require('./zcodeLive')
const zcodeEngine = require('./zcodeEngine')
const zcodeStore = require('./zcodeStore')
const deva = require('./devaIndex')
const devaLive = require('./devaLive')
const registry = require('./registry')
const uploads = require('./uploads')
const computerFiles = require('./computerFiles')

// A relative path in a file-card existence check is resolved against the
// session's working directory — the rule every store's readFile already
// follows, so what the card opens is what the check confirmed
computerFiles.setDirectoryResolver((sessionId) => {
  try {
    if (rollout.isCodexSession(sessionId)) return rollout.sessionDirectory(sessionId) || ''
    if (deva.isDevaSession(sessionId)) return deva.sessionDirectory(sessionId) || ''
    if (zcodeStore.isZcodeSession(sessionId)) return zcodeStore.sessionDirectory(sessionId) || ''
  } catch {}
  return ''
})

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

/**
 * Before the relay link is up a send still goes through (it connects on
 * demand), so uploads are on offer too; the rest stays read-only until then.
 */
function zcodeIdleCaps() {
  return { ...zcode.READONLY_CAPS, attachments: true, resume: true, share: true, spawn: true }
}

/** Agent-side session rows (codex + zcode + deva) for merging into GET /api/sessions. */
function agentSessions() {
  const discovered = live.discoveredCaps()   // null without codex CLI
  const rows = rollout.sessionRows(_liveMapWithDiscovered(discovered))
  const zRows = zcode.listSessions().map(r => ({
    ...r,
    // 发送/新建能力取决于 ws2 中继是否已连接（连接会占用官方手机端位）
    capabilities: zcodeLive.isReady() ? zcodeLive.LIVE_CAPS : zcodeIdleCaps(),
  }))
  return rows.concat(zRows, deva.sessionRows(devaLive.view()))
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
    detail.session.capabilities = zcodeLive.isReady() ? zcodeLive.LIVE_CAPS : zcodeIdleCaps()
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
 * The newest page of a ZCode session, followed by what the user sent that
 * ZCode has queued behind the answer that is running (zcodeStore.queuedInputs):
 * it was sent after everything the store has, so it goes after the stream too.
 */
function withQueued(sessionId, result) {
  try {
    const queued = zcodeStore.queuedInputs(sessionId)
    if (!queued.length || !result || !Array.isArray(result.messages)) return result
    return { ...result, messages: result.messages.concat(queued) }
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
          // Files land in the inbox (uploads.js); the agent reads them by path
          const text = uploads.textWithNote(id, body && body.text, body && body.attachments)
          if (!text) return err(400, 'text is required')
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
      case 'upload':
        if (method !== 'POST') return err(405, 'method not allowed')
        return uploads.handle(method, p, body)
      case 'file':
        // 预览 on a tool card: the file as it is on disk now (home only, see
        // computerFiles); a relative path is against the session's folder
        if (method !== 'GET') return err(405, 'method not allowed')
        return rollout.readFile(id, query.path)
          .then(data => ok({ success: true, data }))
          .catch(e => err(e.status || 500, e.message))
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
    const unsupported = ['permission-mode', 'resume', 'compact']
    if (unsupported.includes(action)) {
      return err(400, `Codex 会话暂不支持该操作: ${action}`)
    }
    return err(404, 'not found')
  }

  if (deva.isDevaSession(id)) {
    const view = devaLive.view()
    if (action === '') return method === 'GET' ? ok(deva.sessionDetail(id, view)) : err(405, 'method not allowed')
    switch (action) {
      case 'messages':
        if (method === 'GET') return ok(deva.readMessages(id, intParam(query.limit), intParam(query.beforeSeq), view))
        if (method === 'POST') {
          const text = body && typeof body.text === 'string' ? body.text : ''
          const attachments = body && body.attachments
          if (!text.trim() && !(Array.isArray(attachments) && attachments.length)) return err(400, 'text is required')
          return devaLive.sendMessage(id, text, attachments)
            .then(r => ok(r))
            .catch(e => err(502, e.message))
        }
        return err(405, 'method not allowed')
      case 'upload':
        if (method !== 'POST') return err(405, 'method not allowed')
        return uploads.handle(method, p, body)
      case 'file':
        // 预览 on a tool card, or a picture the user sent (deva-media:<blob>):
        // the file as it is on disk now (home only, see computerFiles); a
        // relative path is against the session's folder
        if (method !== 'GET') return err(405, 'method not allowed')
        return deva.readFile(id, query.path)
          .then(data => ok({ success: true, data }))
          .catch(e => err(e.status || 500, e.message))
      case 'abort':
        return devaLive.stop(id)
          .then(r => ok(r))
          .catch(e => err(502, e.message))
      case 'archive':
        return devaLive.archive(id, true)
          .then(() => ok({ ok: true }))
          .catch(e => err(502, e.message))
      case 'permission-mode':
        // Deva has no per-tool permission prompts (exec policy is desktop-owned)
        return method === 'POST' ? ok({ ok: true }) : err(405, 'method not allowed')
      default:
        break
    }
    // approve / deny answer one of Deva's interaction cards (plan, ask, mount …)
    const perm = /^permissions\/([^/]+)\/(approve|deny)$/.exec(action)
    if (perm) {
      return devaLive.respond(id, perm[1], perm[2], body || {})
        .then(r => ok(r))
        .catch(e => err(502, e.message))
    }
    const unsupported = ['resume', 'compact', 'delete']
    if (unsupported.includes(action)) {
      return err(400, `Deva 会话暂不支持该操作: ${action}`)
    }
    return err(404, 'not found')
  }

  if (zcode.isZcodeSession(id)) {
    // The session's queue, acted on from the phone. Both are commands ZCode
    // takes only against the state of the session as it is right now
    // (zcodeLive.queueCommand); its answer is the response, a refusal says why
    const sendNow = /^queue\/([^/]{1,120})\/send-now$/.exec(action)
    if (sendNow || action === 'queue/resume') {
      if (method !== 'POST') return err(405, 'method not allowed')
      if (sendNow && !zcodeStore.isQueued(id, sendNow[1])) return err(404, '这条消息已不在排队中')
      if (!sendNow && zcodeStore.queuedIds(id).length === 0) return err(404, '没有排队中的消息')
      const run = sendNow ? zcodeLive.sendQueuedNow(id, sendNow[1]) : zcodeLive.resumeQueue(id)
      return run
        .then(r => ok(r))
        .catch(e => err(Number.isInteger(e.status) ? e.status : 502, e.message))
    }
    switch (action) {
      case '': return method === 'GET' ? ok(zcodeDetail(id)) : err(405, 'method not allowed')
      case 'messages':
        if (method === 'GET') {
          // Primary: direct read-only SQLite (no runtime conflicts, works while
          // the desktop app holds the session). Fallback: engine; then notice.
          const beforeSeq = intParam(query.beforeSeq)
          const fromStore = zcodeStore.available() ? zcodeStore.readMessages(id, intParam(query.limit), beforeSeq) : null
          // The live overlay belongs to the newest page — older pages are settled history.
          // So does what the user sent that ZCode has queued behind the answer
          // that is running: it goes after it, until ZCode writes it into the conversation
          if (fromStore) return ok(beforeSeq === null ? withQueued(id, applyStreamOverlay(id, fromStore)) : fromStore)
          return zcodeEngine.readMessages(id)
            .then(r => (r.error ? Promise.reject(new Error(r.error)) : r))
            .then(r => ok(applyStreamOverlay(id, r)))
            .catch(() => ok(zcode.readMessages(id)))
        }
        if (method === 'POST') {
          const attachments = body && body.attachments
          // Only staged files go through the protocol; inbox files are named in the text
          const { native, inbox } = uploads.splitInbox(attachments)
          const text = uploads.textWithNote(id, body && body.text, inbox)
          if (!text && native.length === 0) return err(400, 'text is required')
          // How to take it while an answer is running (queue / startNow / guide);
          // left out, the desktop decides
          const delivery = body && body.delivery !== undefined ? String(body.delivery) : ''
          if (delivery && zcodeLive.DELIVERIES.indexOf(delivery) < 0) return err(400, 'delivery 只能是 queue、startNow 或 guide')
          return zcodeLive.sendMessage(id, text, native, delivery)
            .then(r => ok(r))
            .catch(e => err(Number.isInteger(e.status) ? e.status : 502, e.message))
        }
        return err(405, 'method not allowed')
      case 'abort':
        // 中止: the conversation command ZCode's own client sends to stop the
        // answer that is running
        if (method !== 'POST') return err(405, 'method not allowed')
        return zcodeLive.stopSession(id)
          .then(r => ok(r))
          .catch(e => err(Number.isInteger(e.status) ? e.status : 502, e.message))
      case 'upload':
        // {filename, content (base64), mimeType} → {path}, sent back in the
        // message's attachments; images go through the protocol, other files
        // to the inbox
        if (method !== 'POST') return err(405, 'method not allowed')
        return uploads.handle(method, p, body)
      case 'permission-mode':
        // Old miniprogram versions send this automatically — no-op success
        // keeps them quiet; ZCode permission mode is desktop-owned.
        return method === 'POST' ? ok({ ok: true }) : err(405, 'method not allowed')
      case 'file':
        // 预览 on an Edit / Write card: the file as it is on disk now
        if (method !== 'GET') return err(405, 'method not allowed')
        return zcodeStore.readFile(id, query.path)
          .then(data => ok({ success: true, data }))
          .catch(e => err(e.status || 500, e.message))
      default:
        return err(400, '该操作暂不支持 ZCode 会话（引擎读 + 中继发之外的能力开发中）')
    }
  }

  return null   // hub session — caller proxies unchanged
}

/**
 * spawn-session routing; returns a promise of {sessionId} or throws.
 * `options.personaId` is the role a Deva session starts as.
 */
async function spawn(provider, dir, options) {
  if (provider === 'codex') return live.spawnSession(dir)
  if (provider === 'zcode') return zcodeLive.createSession()
  if (provider === 'deva') {
    const want = options && typeof options.personaId === 'string' ? options.personaId : ''
    const list = deva.personas()
    // Deva would refuse a role that has been switched off — say so here
    if (want && !list.some(p => p.id === want)) throw new Error('这个角色在 Deva 里未启用，请重新选择')
    // No role named → 小码酱
    return devaLive.createSession(want || deva.defaultPersona(list))
  }
  throw new Error(`agent ${provider} 暂不支持从手机创建会话`)
}

/** Bring up the agent channels that stay connected for the daemon's lifetime. */
function startLive() { devaLive.start() }

/** Wire the live adapters' change notifications into the SSE broadcast. */
function onSessionEvent(cb) { live.onSessionEvent(cb); zcodeLive.onSessionEvent(cb); devaLive.onSessionEvent(cb) }

module.exports = {
  providers,
  agentSessions,
  mergeSessionLists,
  handleRest,
  handleUpload: uploads.handle,
  handleFs: computerFiles.handle,
  spawn,
  startLive,
  onSessionEvent,
}

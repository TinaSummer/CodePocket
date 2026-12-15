/**
 * Codex rollout files — read-only session discovery & message normalization.
 *
 * Format verified against local ~/.codex/sessions data (codex 0.169):
 *   session_meta   { id, cwd, timestamp, originator }
 *   turn_context   per-turn model/config
 *   response_item  Responses-API items:
 *     message          { role: user|assistant|developer, content: [{type: input_text|output_text, text}] }
 *     reasoning        { summary: [{type:'summary_text',text}...], encrypted_content }
 *     custom_tool_call { call_id, name, input: string, status }
 *     custom_tool_call_output { call_id, output }
 *     function_call    { call_id, name, arguments: json-string }
 *     function_call_output    { call_id, output: [{type:'input_text',text}] | string }
 *   event_msg      item_completed / task_started / task_complete / turn_aborted ...
 *
 * Output shape matches the hub REST model the miniprogram already parses
 * (utils/message-parser.js): messages with content:{role, content:{type:'output', data}}.
 */
const fs = require('fs')
const os = require('os')
const path = require('path')

const computerFiles = require('./computerFiles')

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
const SESSIONS_DIR = path.join(CODEX_HOME, 'sessions')
const PROVIDER = 'codex'

// Reader-side caps when no codex binary is available (live adapter upgrades these)
const READONLY_CAPS = {
  send: false, stop: false, resume: false, approve: false, question: false,
  attachments: false, permissionMode: false, queue: false, compact: false,
  share: true, spawn: false,
}

function sessionId(id) { return `${PROVIDER}:${id}` }
function isCodexSession(id) { return typeof id === 'string' && id.startsWith(PROVIDER + ':') }
function rawId(id) { return String(id).slice(PROVIDER.length + 1) }

// ── Discovery ──

/** Index all rollout files (newest first). Light: reads only session_meta line. */
function listSessions(limit = 60) {
  const files = []
  try {
    // sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl — walk 2 levels of months/days
    const years = readdirSafe(SESSIONS_DIR)
    for (const y of years) {
      for (const m of readdirSafe(path.join(SESSIONS_DIR, y))) {
        for (const d of readdirSafe(path.join(SESSIONS_DIR, y, m))) {
          const dirPath = path.join(SESSIONS_DIR, y, m, d)
          for (const f of readdirSafe(dirPath)) {
            if (f.startsWith('rollout-') && f.endsWith('.jsonl')) {
              files.push(path.join(dirPath, f))
            }
          }
        }
      }
    }
  } catch { return [] }

  const sessions = []
  for (const file of files) {
    const meta = readMeta(file)
    if (!meta) continue
    sessions.push({
      file,
      id: meta.id,
      cwd: meta.cwd || '',
      title: meta.cwd ? meta.cwd.split('/').filter(Boolean).pop() || meta.cwd : meta.id,
      updatedAt: meta.mtimeMs,
      createdAt: meta.timestamp ? Date.parse(meta.timestamp) : meta.mtimeMs,
      originator: meta.originator || '',
    })
  }
  sessions.sort((a, b) => b.updatedAt - a.updatedAt)
  return sessions.slice(0, limit)
}

function readdirSafe(dir) {
  try { return fs.readdirSync(dir) } catch { return [] }
}

/** Read only the first line (session_meta) + file mtime — cheap and WAL-free. */
function readMeta(file) {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(65536)
      const n = fs.readSync(fd, buf, 0, buf.length, 0)
      const nl = buf.indexOf(0x0a, 0, n)
      const line = buf.slice(0, nl > 0 ? nl : n).toString('utf8')
      const rec = JSON.parse(line)
      if (rec.type !== 'session_meta') return null
      const p = rec.payload || {}
      if (!p.id) return null
      return { ...p, mtimeMs: fs.fstatSync(fd).mtimeMs }
    } finally { fs.closeSync(fd) }
  } catch { return null }
}

/** Hub-shaped list rows for the miniprogram (mapSession-compatible). */
function sessionRows(liveCapsByRawId) {
  return listSessions().map(s => {
    const live = liveCapsByRawId && liveCapsByRawId[s.id]
    return {
      id: sessionId(s.id),
      active: !!live && !!live.active,
      thinking: !!live && !!live.active,
      updatedAt: Math.round(s.updatedAt),
      pendingRequestsCount: live ? live.pendingCount : 0,
      metadata: {
        name: s.title,
        path: s.cwd,
        provider: PROVIDER,
      },
      capabilities: live ? live.caps : READONLY_CAPS,
    }
  })
}

// ── Message normalization ──

/**
 * Parse one rollout file into hub-shaped messages (oldest first).
 * Envelope mirrors the hub: { id, createdAt, invokedAt, status, content:{role, content:{type:'output',data}} }
 */
function readMessages(sessionIdStr) {
  if (!isCodexSession(sessionIdStr)) return null
  const id = rawId(sessionIdStr)
  const file = findRolloutFile(id)
  if (!file) return { messages: [], page: { hasMore: false, nextBeforeSeq: null } }

  const lines = fs.readFileSync(file, 'utf8').split('\n')
  const messages = []
  let seq = 0

  // Accumulator: consecutive agent-ish items merge into one agent message.
  // Tool outputs attach INTO the agent envelope's blocks — the parser's
  // parseAgentBlocks tool_result branch pairs state and hides them there;
  // emitting them as user messages left empty bubbles + tools stuck running.
  let agentBlocks = null
  let agentAt = null
  let resultBlocks = null

  const flushAgent = () => {
    if (agentBlocks && agentBlocks.length) {
      messages.push(envelope(`m${seq++}`, agentAt, 'agent', agentBlocks))
    }
    agentBlocks = null
  }
  const flushResults = () => {
    if (resultBlocks && resultBlocks.length) {
      if (agentBlocks) {
        // same turn: results belong to this agent message
        for (const b of resultBlocks) agentBlocks.push(b)
      } else {
        // results after a user message (orphaned) — append to the last agent
        // envelope so its tools complete
        const lastAgent = [...messages].reverse().find(m => m.content.role === 'agent')
        if (lastAgent) {
          const target = lastAgent.content.content.data.message.content
          for (const b of resultBlocks) target.push(b)
        }
      }
    }
    resultBlocks = null
  }

  for (const line of lines) {
    if (!line) continue
    let rec
    try { rec = JSON.parse(line) } catch { continue }
    if (rec.type !== 'response_item') continue
    const item = rec.payload
    if (!item || typeof item !== 'object') continue
    const at = rec.timestamp ? Date.parse(rec.timestamp) : undefined

    switch (item.type) {
      case 'message': {
        const role = item.role
        const texts = (item.content || [])
          .filter(c => c && typeof c.text === 'string')
          .map(c => c.text)
          .join('\n')
        if (!texts) break
        if (role === 'user') {
          flushAgent(); flushResults()
          // Skip codex-injected environment context — display noise on the phone
          if (texts.startsWith('<environment_context>')) break
          messages.push(envelope(`m${seq++}`, at, 'user', [{ type: 'text', text: texts }]))
        } else if (role === 'assistant') {
          flushResults()
          if (!agentBlocks) { agentBlocks = []; agentAt = at }
          agentBlocks.push({ type: 'text', text: texts })
        }
        // developer/system messages are not shown
        break
      }
      case 'reasoning': {
        const text = (item.summary || [])
          .filter(s => s && typeof s.text === 'string')
          .map(s => s.text).join('\n')
        // encrypted_content is opaque; empty summary → nothing to display
        if (text) {
          if (!agentBlocks) { agentBlocks = []; agentAt = at }
          agentBlocks.push({ type: 'thinking', text })
        }
        break
      }
      case 'custom_tool_call':
      case 'function_call': {
        flushResults()
        if (!agentBlocks) { agentBlocks = []; agentAt = at }
        agentBlocks.push(toToolUse(item))
        break
      }
      case 'custom_tool_call_output':
      case 'function_call_output': {
        // keep accumulating into the CURRENT agent envelope (results may
        // interleave with more tool_use calls in the same turn)
        if (!resultBlocks) resultBlocks = []
        resultBlocks.push(toToolResult(item))
        flushResults()
        break
      }
      default:
        break
    }
  }
  flushAgent(); flushResults()

  // Newest-last; hub pagination fields (page) — rollouts are small, return all
  return { messages, page: { hasMore: false, nextBeforeSeq: null } }
}

function envelope(id, createdAt, role, blocks) {
  // Hub ground truth (verified): user messages carry content={type:'text',...}
  // directly; agent messages are wrapped in the output envelope. The parser
  // (extractUserText) only reads the flat user shape.
  if (role === 'user') {
    const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n')
    return {
      id,
      createdAt: createdAt || Date.now(),
      invokedAt: createdAt || null,
      status: 'completed',
      content: { role, content: { type: 'text', text, attachments: [] } },
    }
  }
  const data = { type: 'assistant', message: { content: blocks } }
  return {
    id,
    createdAt: createdAt || Date.now(),
    invokedAt: createdAt || null,
    status: 'completed',
    content: { role, content: { type: 'output', data } },
  }
}

function toToolUse(item) {
  const name = item.name || 'tool'
  let input = {}
  if (item.type === 'function_call') {
    try { input = JSON.parse(item.arguments || '{}') } catch { input = { command: item.arguments } }
  } else {
    // custom_tool_call: input is a raw string (often a JS-style expression) —
    // show it verbatim as the command summary
    input = { command: typeof item.input === 'string' ? item.input : JSON.stringify(item.input) }
  }
  return { type: 'tool_use', id: item.call_id || item.id || undefined, name, input }
}

function toToolResult(item) {
  let text = ''
  const out = item.output
  if (typeof out === 'string') text = out
  else if (Array.isArray(out)) {
    text = out.map(c => (c && typeof c.text === 'string') ? c.text : '').join('\n')
  } else if (out && typeof out === 'object') text = JSON.stringify(out)
  return { type: 'tool_result', tool_use_id: item.call_id, content: text, is_error: false }
}

function findRolloutFile(id) {
  // Sessions are nested by date; matching by filename suffix avoids a full walk
  // when possible: rollout-<timestamp>-<id>.jsonl
  const years = readdirSafe(SESSIONS_DIR)
  for (const y of years) {
    for (const m of readdirSafe(path.join(SESSIONS_DIR, y))) {
      for (const d of readdirSafe(path.join(SESSIONS_DIR, y, m))) {
        const dirPath = path.join(SESSIONS_DIR, y, m, d)
        for (const f of readdirSafe(dirPath)) {
          if (f.endsWith('-' + id + '.jsonl')) return path.join(dirPath, f)
        }
      }
    }
  }
  return null
}

/** Session detail (hub shape) — read-only unless the live adapter enriches it. */
function sessionDetail(sessionIdStr, live) {
  if (!isCodexSession(sessionIdStr)) return null
  const id = rawId(sessionIdStr)
  const file = findRolloutFile(id)
  const meta = file ? readMeta(file) : null
  const requests = live && live.pending ? live.pending : {}
  return {
    session: {
      id: sessionIdStr,
      active: !!(live && live.active),
      thinking: !!(live && live.active),
      updatedAt: live && live.updatedAt ? live.updatedAt : (meta ? Math.round(meta.mtimeMs) : Date.now()),
      metadata: {
        name: meta && meta.cwd ? meta.cwd.split('/').filter(Boolean).pop() : id,
        path: meta ? meta.cwd : '',
        provider: PROVIDER,
      },
      capabilities: live ? live.caps : READONLY_CAPS,
      agentState: {
        requests,
        controlledByUser: false,
      },
    },
  }
}

// ── files for the phone (the 预览 button on a tool card) ──

/** The folder the session runs in (session_meta.cwd), or null. */
function sessionDirectory(sessionIdStr) {
  if (!isCodexSession(sessionIdStr)) return null
  const file = findRolloutFile(rawId(sessionIdStr))
  const meta = file ? readMeta(file) : null
  return (meta && typeof meta.cwd === 'string' && meta.cwd) || null
}

/**
 * A file in the shape of the hub's /file route: a path from a tool input —
 * a relative one is against the session's folder — under the boundary every
 * agent shares (computerFiles).
 */
async function readFile(sessionIdStr, requested) {
  let file = requested
  let dir = null
  const expanded = typeof file === 'string' ? file.replace(/^~(?=$|[\\/])/, os.homedir()) : ''
  if (expanded && !path.isAbsolute(expanded)) {
    dir = sessionDirectory(sessionIdStr)
    if (!dir) throw Object.assign(new Error('相对路径需要该会话的工作目录'), { status: 400 })
    file = path.resolve(dir, file)
  } else if (expanded) {
    dir = sessionDirectory(sessionIdStr)
  }
  // The session's own folder is previewable even where it is hidden
  // 预览走 previewRead：agent 写到 ~/.xxx、~/Library 的文件也要能看，home 外仍拒
  return computerFiles.previewRead(file)
}

module.exports = {
  isCodexSession,
  sessionId,
  rawId,
  listSessions,
  sessionRows,
  readMessages,
  sessionDetail,
  sessionDirectory,
  readFile,
  READONLY_CAPS,
  CODEX_HOME,
}

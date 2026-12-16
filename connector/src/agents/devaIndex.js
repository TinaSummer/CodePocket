/**
 * Deva (deva.chat desktop agent, open source: sqfcyily/deva) — read-only
 * session discovery & message normalization from ~/.deva/data/chats.
 *
 * Format verified against local ~/.deva (Deva 0.1.15) and the v0.1.18 source
 * (apps/desktop/src/main/services/{chat-store,chat-display,media-store}.ts):
 *   _index.json               [{ id, title, createdAt, updatedAt, personaId?, focusRoot?, model?, effort? }]
 *   <id>.json                 StoredSession — the sidecars below plus:
 *     messages[]              { role:'user'|'assistant', content: string | ContentPart[] }
 *       ContentPart           text{ text, display? } | image/document{ blob, name? }
 *                             | tool_use{ id, name, input } | tool_result{ toolUseId, content, isError }
 *     compacted?{count,file}  the first `count` messages of the full history live in
 *                             <id>.compacted-<ts>.jsonl (one Message per line)
 *     archived? / parentId?   archived = out of the default list; parentId = member
 *                             (sub-agent) session — never listed, only opened from its parent
 *
 * Rendering rules are ported from chat-display.ts (toDisplayMessages): engine-
 * injected user messages are dropped (compaction summaries ⟦deva:compaction⟧,
 * self-heal nudges ⟦deva:auto⟧), tool results fold back into the assistant turn
 * that raised them, skill-expanded prompts collapse to what the user typed.
 *
 * Output shape matches the hub REST model the miniprogram already parses
 * (utils/message-parser.js) — the same contract as codexRollout / zcodeStore.
 * Control (send / stop / prompts) is devaLive's job; nothing here talks to Deva.
 */
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')

const computerFiles = require('./computerFiles')

const DEVA_HOME = process.env.DEVA_HOME || path.join(os.homedir(), '.deva')
const CHATS_DIR = path.join(DEVA_HOME, 'data', 'chats')
const INDEX_FILE = path.join(CHATS_DIR, '_index.json')
const PROVIDER = 'deva'

// Reader-side caps until the phone channel is paired and connected (devaLive upgrades these)
const READONLY_CAPS = {
  send: false, stop: false, resume: false, approve: false, question: false,
  attachments: false, permissionMode: false, queue: false, compact: false,
  share: true, spawn: false,
}

// Markers Deva writes into user messages (chat-display.ts / compaction.ts / skill-invoke.ts)
const COMPACT_MARKER = '⟦deva:compaction⟧'   // context-compaction summary
const AUTO_MARKER = '⟦deva:auto⟧'            // engine self-heal nudge (truncated / empty turn)
const NOTIFY_MARKER = '⟦deva:notify⟧'        // background task notification; headline = first line
const INSERT_MARKER = '⟦deva:insert⟧'        // user message inserted into a running turn
const MEMBER_TASK_MARKER = '⟦deva:member-task⟧'
const ATTACH_PREFIXES = ['[附件文件] ', '[附件文件夹] ', '[附件文件路径] ']
const SKILL_HEAD = '（用户通过 '
const SKILL_BLOCK_END = '\n===== 指令结束 ====='
const SKILL_LEAD_REST = '\n\n用户补充：'
const SKILL_INLINE_REST = '\n\n用户的消息：'

// Tool payloads can be huge (file contents, command output) — keep the same cap
// as zcodeStore and the connector's slim policy so mobile refreshes stay small.
const TOOL_TEXT_MAX = 600
// Soft cap on one page of history (see readMessages).
const PAGE_BYTES = 256 * 1024

function sessionId(id) { return `${PROVIDER}:${id}` }
function isDevaSession(id) { return typeof id === 'string' && id.startsWith(PROVIDER + ':') }
function rawId(id) { return String(id).slice(PROVIDER.length + 1) }

function available() {
  try { return fs.statSync(INDEX_FILE).isFile() } catch { return false }
}

/** Deva's id for 小码酱 — the role a new session starts as when none is named. */
const DEFAULT_PERSONA_ID = 'xiaomajiang'

/**
 * Roles a new session can start with: the ids Deva has enabled
 * (config.json → personas.enabled), named from personas/<id>.md's front
 * matter. Read on every call, so toggling a role in Deva needs no restart.
 */
function personas() {
  let enabled = []
  try {
    const cfg = readJson(path.join(DEVA_HOME, 'config.json'))
    const map = (cfg && cfg.personas && cfg.personas.enabled) || {}
    enabled = Object.keys(map).filter(id => map[id] && safeId(id))
  } catch { return [] }
  return enabled.map(id => {
    let name = id
    try {
      const m = /^name:[ \t]*(.+)[ \t]*$/m.exec(fs.readFileSync(path.join(DEVA_HOME, 'personas', `${id}.md`), 'utf8'))
      if (m) name = m[1].trim().replace(/^["']|["']$/g, '')
    } catch {}
    return { id, name }
  })
}

/** 小码酱 when Deva has it enabled, else the first enabled role, else none. */
function defaultPersona(list) {
  const enabled = Array.isArray(list) ? list : []
  return enabled.some(p => p && p.id === DEFAULT_PERSONA_ID)
    ? DEFAULT_PERSONA_ID
    : ((enabled[0] && enabled[0].id) || '')
}

/** The id becomes a file name on our side too — refuse anything path-like. */
function safeId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_.-]{1,120}$/.test(id) && !id.startsWith('.')
}

// ── Session files ──

// id → { key, s, env }. Deva rewrites a session file after every step, so the
// (mtime, size) pair is the invalidation signal; `env` is the normalized message
// list, compiled lazily and reused while the file is unchanged.
const cache = new Map()
const CACHE_MAX = 40

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function readIndex() {
  const idx = readJson(INDEX_FILE)
  return Array.isArray(idx) ? idx : []
}

function readdirSafe(dir) {
  try { return fs.readdirSync(dir) } catch { return [] }
}

/** The first `count` lines of a compacted history; null when missing or short. */
function readCompacted(c) {
  if (!c || typeof c.file !== 'string' || !/^[A-Za-z0-9_.-]{1,160}\.jsonl$/.test(c.file)) return null
  if (!Number.isInteger(c.count) || c.count < 0) return null
  try {
    const lines = fs.readFileSync(path.join(CHATS_DIR, c.file), 'utf8').split('\n')
    const out = []
    for (const line of lines) {
      if (out.length >= c.count) break
      if (!line) continue
      const m = JSON.parse(line)
      if (m && typeof m === 'object') out.push(m)
    }
    return out.length === c.count ? out : null
  } catch { return null }
}

/** Cached session entry { key, s, env } for a readable session file, else null. */
function loadEntry(id) {
  if (!safeId(id)) return null
  const file = path.join(CHATS_DIR, `${id}.json`)
  let key
  try {
    const st = fs.statSync(file)
    key = `${st.mtimeMs}:${st.size}`
  } catch { return null }
  const hit = cache.get(id)
  if (hit && hit.key === key) return hit

  let s
  try {
    s = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch { return null }   // missing, or mid-rewrite — the caller simply sees no history yet
  if (!s || typeof s !== 'object' || !Array.isArray(s.messages)) return null
  // Full history = the compacted prefix + whatever the main file still holds
  // (chat-store.ts loadSessionFile). A torn read leaves only the newer part.
  if (s.compacted) {
    const older = readCompacted(s.compacted)
    if (older) s.messages = older.concat(s.messages)
  }
  const entry = { key, s, env: null }
  cache.delete(id)
  cache.set(id, entry)
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value)
  return entry
}

// ── Discovery ──

/**
 * Session metas, newest first. Member sessions are left out, like Deva's own
 * list; archived ones are returned with a flag for the caller to filter.
 */
function listMetas(limit = 60) {
  const byId = new Map()
  for (const m of readIndex()) {
    if (m && safeId(m.id)) byId.set(m.id, { ...m })
  }
  // Deva registers a session in the index only once it first saves it — pick
  // up files the index does not know about yet.
  for (const f of readdirSafe(CHATS_DIR)) {
    const m = /^(.+)\.json$/.exec(f)
    if (!m || m[1] === '_index' || byId.has(m[1])) continue
    try { byId.set(m[1], { id: m[1], updatedAt: fs.statSync(path.join(CHATS_DIR, f)).mtimeMs }) } catch {}
  }

  const candidates = [...byId.values()]
    .map(m => ({ ...m, updatedAt: Number(m.updatedAt) > 0 ? Number(m.updatedAt) : 0 }))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit)

  const out = []
  for (const meta of candidates) {
    const entry = loadEntry(meta.id)
    const d = entry && entry.s
    if (d && d.parentId) continue
    out.push({
      id: meta.id,
      title: (d && d.title) || meta.title || '',
      createdAt: (d && d.createdAt) || meta.createdAt || meta.updatedAt,
      updatedAt: (d && d.updatedAt) || meta.updatedAt,
      personaId: (d && d.personaId) || meta.personaId || '',
      focusRoot: (d && d.focusRoot) || meta.focusRoot || null,
      model: (d && d.model) || meta.model || '',
      archived: !!(d && d.archived),
    })
  }
  return out
}

/**
 * Hub-shaped list rows for the miniprogram. `view` is devaLive.view(): the
 * session states Deva pushed, the open prompts per session, and the caps that
 * go with being connected. Without it every row is read-only.
 */
function sessionRows(view) {
  const states = (view && view.states) || new Map()
  const pending = (view && view.pending) || new Map()
  const caps = (view && view.caps) || READONLY_CAPS
  const rows = []
  const listed = new Set()
  for (const m of listMetas()) {
    if (m.archived) continue
    listed.add(m.id)
    const busy = isBusy(states.get(m.id))
    rows.push({
      id: sessionId(m.id),
      active: busy,
      thinking: busy,
      updatedAt: Math.round(m.updatedAt) || Date.now(),
      pendingRequestsCount: pending.get(m.id) || 0,
      metadata: {
        name: m.title || '新对话',
        path: m.focusRoot || '',
        provider: PROVIDER,
        model: m.model || '',
        persona: m.personaId || '',
      },
      capabilities: caps,
    })
  }
  // Sessions Deva has not saved yet (created from the phone) exist only on the
  // live channel until their first turn lands in a file.
  for (const [sid, st] of states) {
    if (listed.has(sid) || !st || st.archived || st.hidden) continue
    const busy = isBusy(st)
    rows.push({
      id: sessionId(sid),
      active: busy,
      thinking: busy,
      updatedAt: st.updatedAt || Date.now(),
      pendingRequestsCount: pending.get(sid) || 0,
      metadata: { name: st.title || '新对话', path: '', provider: PROVIDER, model: st.model || '', persona: st.personaId || '' },
      capabilities: caps,
    })
  }
  return rows
}

function isBusy(st) {
  return !!(st && typeof st === 'object' && st.busy === true)
}

/** Session detail (hub shape) — file-backed, enriched by the live channel when connected. */
function sessionDetail(sessionIdStr, view) {
  if (!isDevaSession(sessionIdStr)) return null
  const id = rawId(sessionIdStr)
  const states = (view && view.states) || new Map()
  const caps = (view && view.caps) || READONLY_CAPS
  const st = states.get(id)
  const entry = loadEntry(id)
  const d = entry && entry.s
  if (!d && !st) return { session: null }
  const title = (d && d.title) || (st && st.title) || ''
  const busy = isBusy(st)
  return {
    session: {
      id: sessionIdStr,
      active: busy,
      thinking: busy,
      updatedAt: Math.round((d && d.updatedAt) || (st && st.updatedAt) || Date.now()),
      metadata: {
        name: title || '新对话',
        path: (d && d.focusRoot) || '',
        provider: PROVIDER,
        model: (d && d.model) || (st && st.model) || '',
        persona: (d && d.personaId) || '',
      },
      capabilities: caps,
      agentState: {
        requests: (view && view.requests) ? view.requests(id) : {},
        controlledByUser: false,
      },
    },
  }
}

// ── Message normalization ──

/**
 * Newest bubbles in chronological order, paged with the hub contract:
 * page.nextBeforeSeq is the cursor for the next-older page (`beforeSeq` →
 * bubbles with a lower index), so consecutive pages never overlap.
 *
 * A page holds at most `limit` bubbles and, as a soft cap, about PAGE_BYTES: a
 * Deva turn packs every tool call of the turn into one bubble, so a fixed
 * count can easily be megabytes. The newest bubble is always returned whole.
 */
function readMessages(sessionIdStr, limit, beforeSeq, view) {
  const env = isDevaSession(sessionIdStr) ? envelopesOf(rawId(sessionIdStr)) : null
  if (!env) return { messages: [], page: { hasMore: false, nextBeforeSeq: null } }

  const size = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50
  const next = Number.isInteger(beforeSeq) ? Math.min(Math.max(beforeSeq, 0), env.length) : env.length
  let start = next
  let bytes = 0
  while (start > 0 && next - start < size && (start === next || bytes <= PAGE_BYTES)) {
    start--
    bytes += Buffer.byteLength(JSON.stringify(env[start]), 'utf8')
  }
  const hasMore = start > 0
  let messages = env.slice(start, next)
  const busy = isBusy(view && view.states && view.states.get(rawId(sessionIdStr)))
  if (!busy && next === env.length) messages = settleDangling(messages)
  return { messages, page: { hasMore, nextBeforeSeq: hasMore ? start : null } }
}

function envelopesOf(id) {
  const entry = loadEntry(id)
  if (!entry) return null
  if (!entry.env) entry.env = compile(entry.s)
  return entry.env
}

/**
 * A turn that died with the app (crash / force-quit mid-tool) leaves tool_use
 * blocks without results; the miniprogram would keep those cards spinning.
 * Deva repairs these on its next load — mirror that for idle sessions.
 */
function settleDangling(messages) {
  const last = messages[messages.length - 1]
  if (!last || last.content.role !== 'agent') return messages
  const blocks = last.content.content.data.message.content
  const done = new Set(blocks.filter(b => b && b.type === 'tool_result').map(b => b.tool_use_id))
  const dangling = blocks.filter(b => b && b.type === 'tool_use' && !done.has(b.id))
  if (!dangling.length) return messages
  const fixed = blocks.concat(dangling.map(b => ({
    type: 'tool_result', tool_use_id: b.id, content: '（未完成：这次调用结束时 Deva 已退出）', is_error: true,
  })))
  return messages.slice(0, -1).concat([{
    ...last,
    content: { ...last.content, content: { ...last.content.content, data: { ...last.content.content.data, message: { content: fixed } } } },
  }])
}

const clip = s => (s.length > TOOL_TEXT_MAX ? `${s.slice(0, TOOL_TEXT_MAX)}\n…(已省略 ${s.length - TOOL_TEXT_MAX} 字符)` : s)

function toolUse(p) {
  let input = p.input
  if (typeof input === 'string') { try { input = JSON.parse(input) } catch { input = { input } } }
  if (!input || typeof input !== 'object' || Array.isArray(input)) input = { value: input === undefined ? '' : String(input) }
  const slim = {}
  for (const [k, v] of Object.entries(input)) slim[k] = typeof v === 'string' ? clip(v) : v
  return { type: 'tool_use', id: p.id, name: p.name || 'tool', input: slim }
}

function toolResult(p) {
  let text = ''
  if (typeof p.content === 'string') text = p.content
  else if (Array.isArray(p.content)) text = p.content.map(c => (c && typeof c.text === 'string') ? c.text : '').join('\n')
  else if (p.content && typeof p.content === 'object') text = JSON.stringify(p.content)
  return { type: 'tool_result', tool_use_id: p.toolUseId, content: clip(text), is_error: !!p.isError }
}

/** `（用户通过 /技能 显式激活了技能…）…` → what the user actually typed (skill-invoke.ts legacyShown). */
function unwrapSkill(text) {
  if (typeof text !== 'string' || !text.startsWith(SKILL_HEAD)) return text
  const first = /^\/([^\s、]+)/.exec(text.slice(SKILL_HEAD.length))
  const end = text.lastIndexOf(SKILL_BLOCK_END)
  if (!first || end < SKILL_HEAD.length) return text
  const after = text.slice(end + SKILL_BLOCK_END.length)
  if (after.startsWith(SKILL_INLINE_REST)) return after.slice(SKILL_INLINE_REST.length)
  if (after.startsWith(SKILL_LEAD_REST)) return `/${first[1]} ${after.slice(SKILL_LEAD_REST.length)}`
  return `/${first[1]}${after}`
}

/** Bubble text of a user text part: what the user typed when Deva stored it (display), else the unwrapped skill body. */
function shownText(p) {
  if (typeof p === 'string') return unwrapSkill(p)
  if (typeof p.display === 'string') return p.display
  return unwrapSkill(p.text)
}

/** Attachment chips of a user message, as one display line (names only — the bytes stay on disk). */
function attachmentsNote(parts) {
  const names = []
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue
    if (p.type === 'image') names.push(p.name || '图片')
    else if (p.type === 'document') names.push(p.name || '文档')
    else if (p.type === 'text' && typeof p.text === 'string') {
      for (const prefix of ATTACH_PREFIXES) {
        if (p.text.startsWith(prefix)) { names.push(p.text.slice(prefix.length).split('\n')[0].trim()); break }
      }
    }
  }
  return names.length ? `📎 ${names.join('、')}` : ''
}

// Deva keeps an attached picture or document as a file named by its hash in ~/.deva/data/media
const MEDIA_REF = /^deva-media:([0-9a-f]{8,128})$/

/**
 * What the user attached, for the phone: a picture is a `remote-image` that
 * the phone fetches by `path` (readFile) to show it again in the history; a
 * document is a file chip that can be fetched the same way.
 */
function attachmentsOf(parts) {
  const out = []
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue
    if (p.type !== 'image' && p.type !== 'document') continue
    const ref = `deva-media:${String(p.blob || '')}`
    if (!MEDIA_REF.test(ref)) continue
    const image = p.type === 'image'
    out.push({
      type: image ? 'remote-image' : 'file',
      filename: p.name || (image ? '图片' : '文档'),
      mimeType: String(p.mediaType || ''),
      path: ref,
    })
  }
  return out
}

/**
 * StoredSession → hub-shaped messages (oldest first).
 *
 * One assistant bubble per turn: Deva persists a turn as several assistant
 * messages separated by tool_result user messages, so results fold back into
 * the bubble that raised them (the parser pairs tool_use / tool_result there).
 * Deva keeps no per-message time — bubbles are spread evenly over
 * [createdAt, updatedAt] so the timeline increases instead of reading "now".
 */
function compile(s) {
  const messages = Array.isArray(s.messages) ? s.messages : []
  const out = []
  const seen = new Map()       // id → how many identical bubbles came before
  const push = (role, blocks, text, attachments) => {
    // Content-hash ids: stable while a session only grows, so the phone's
    // message cache keeps matching bubbles across refreshes.
    const key = role + '\u0000' + (role === 'user' ? text : JSON.stringify(blocks))
    const base = crypto.createHash('sha1').update(key).digest('hex').slice(0, 12)
    const n = seen.get(base) || 0
    seen.set(base, n + 1)
    const content = role === 'user'
      ? { type: 'text', text, attachments: attachments || [] }
      : { type: 'output', data: { type: 'assistant', message: { content: blocks } } }
    // Hub ground truth (verified): user bubbles carry content={type:'text',…}
    // directly; agent bubbles are wrapped in the output envelope.
    out.push({
      id: `d${base}${n ? `-${n}` : ''}`,
      createdAt: 0,
      invokedAt: null,
      status: 'completed',
      content: { role: role === 'user' ? 'user' : 'agent', content },
    })
  }

  let agent = null   // open assistant turn: { blocks }
  const closeAgent = () => {
    if (agent && agent.blocks.length) push('agent', agent.blocks)
    agent = null
  }

  for (const m of messages) {
    if (!m || typeof m !== 'object') continue
    const parts = Array.isArray(m.content) ? m.content : null

    if (m.role === 'assistant') {
      if (!agent) agent = { blocks: [] }
      for (const p of (parts || [{ type: 'text', text: typeof m.content === 'string' ? m.content : '' }])) {
        if (!p || typeof p !== 'object') continue
        if (p.type === 'text') {
          if (typeof p.text === 'string' && p.text.trim()) agent.blocks.push({ type: 'text', text: p.text })
        } else if (p.type === 'tool_use') {
          agent.blocks.push(toolUse(p))
        }
      }
      continue
    }
    if (m.role !== 'user') continue

    if (!parts) {
      const text = typeof m.content === 'string' ? m.content : ''
      if (!text) continue
      // Engine-injected, not something the user said
      if (text.startsWith(COMPACT_MARKER) || text.startsWith(AUTO_MARKER)) continue
      if (text.startsWith(NOTIFY_MARKER)) {
        closeAgent()
        push('user', null, `[系统通知] ${text.slice(NOTIFY_MARKER.length).split('\n')[0].trim()}`)
        continue
      }
      closeAgent()
      push('user', null, shownText(text))
      continue
    }

    if (parts.some(p => p && p.type === 'tool_result')) {
      // Tool results: fold back into the turn that raised them. The text parts
      // riding along are messages the user inserted mid-turn.
      for (const p of parts) {
        if (!p || typeof p !== 'object') continue
        if (p.type === 'tool_result' && agent) agent.blocks.push(toolResult(p))
        else if (p.type === 'text' && typeof p.text === 'string' && p.text.startsWith(INSERT_MARKER)) {
          // Stored as marker + a lead-in line for the model + the user's words
          const nl = p.text.indexOf('\n')
          const body = nl < 0 ? '' : p.text.slice(nl + 1)
          if (!body.trim()) continue
          closeAgent()
          push('user', null, body.startsWith(MEMBER_TASK_MARKER) ? body.slice(MEMBER_TASK_MARKER.length) : body)
        }
      }
      continue
    }

    // A real user message, possibly with attachments
    closeAgent()
    const textParts = parts.filter(p => p && p.type === 'text' && typeof p.text === 'string')
    const question = textParts.length ? shownText(textParts[textParts.length - 1]) : ''
    const text = [question, attachmentsNote(parts)].filter(Boolean).join('\n\n')
    if (text) push('user', null, text, attachmentsOf(parts))
  }
  closeAgent()

  // Deva stores no per-message time: spread the bubbles evenly over the
  // session's own [createdAt, updatedAt] (+ index keeps them strictly increasing).
  const t0 = Number.isFinite(s.createdAt) ? s.createdAt : Date.now()
  const span = Math.max(0, (Number.isFinite(s.updatedAt) ? s.updatedAt : t0) - t0)
  const step = out.length > 1 ? span / out.length : 0
  out.forEach((m, i) => { m.createdAt = Math.round(t0 + step * i) + i })
  // A stored user message was already consumed by its turn, so invokedAt must
  // not stay null (same as the codex / zcode readers): the phone reads a null
  // invokedAt as "queued, not started yet" and counts it in「排队中」.
  for (const m of out) m.invokedAt = m.createdAt
  return out
}

// ── files for the phone: the 预览 button on a tool card, and attachments the user sent ──

/** The folder the session works in (focusRoot), or null. */
function sessionDirectory(sessionIdStr) {
  if (!isDevaSession(sessionIdStr)) return null
  const entry = loadEntry(rawId(sessionIdStr))
  const d = entry && entry.s
  const root = (d && typeof d.focusRoot === 'string' && d.focusRoot) || null
  if (root) return root
  // An agent-role chat (a 小码酱, no project mounted) has no focusRoot; its
  // working directory is the agent's own folder — the path every relative
  // path in its tool inputs is against
  const persona = d && typeof d.personaId === 'string' ? d.personaId : ''
  if (persona && /^[A-Za-z0-9_-]{1,64}$/.test(persona)) {
    const dir = path.join(os.homedir(), 'Deva', 'Agents', persona)
    try { if (fs.statSync(dir).isDirectory()) return dir } catch {}
  }
  return null
}

function refuse(status, message) {
  return Object.assign(new Error(message), { status })
}

/**
 * A file in the shape of the hub's /file route. `deva-media:<blob>` is an
 * attached picture or document, read from Deva's media store. Anything else
 * is a path from a tool input — a relative one is against the session's
 * folder — under the boundary every agent shares (computerFiles).
 */
async function readFile(sessionIdStr, requested) {
  const ref = MEDIA_REF.exec(String(requested || ''))
  if (ref) {
    let buf
    try { buf = await fs.promises.readFile(path.join(DEVA_HOME, 'data', 'media', ref[1])) } catch (e) {
      throw refuse(e.code === 'ENOENT' ? 404 : 500, e.code === 'ENOENT' ? '附件已不在电脑上' : `无法读取附件：${e.message}`)
    }
    if (buf.length > computerFiles.MAX_BYTES) {
      throw refuse(413, `附件太大（${Math.round(buf.length / 1024 / 1024)} MB），预览上限 ${computerFiles.MAX_BYTES / 1024 / 1024} MB`)
    }
    return { filename: ref[1].slice(0, 16), content: buf.toString('base64') }
  }
  // Shaped like a ref but not one: never a file on disk, whatever the session's folder holds
  if (typeof requested === 'string' && requested.startsWith('deva-media:')) throw refuse(400, '不是有效的附件引用')
  let file = requested
  let dir = null
  const expanded = typeof file === 'string' ? file.replace(/^~(?=$|[\\/])/, os.homedir()) : ''
  if (expanded && !path.isAbsolute(expanded)) {
    dir = sessionDirectory(sessionIdStr)
    if (!dir) throw refuse(400, '相对路径需要该会话的工作目录')
    file = path.resolve(dir, file)
  } else if (expanded) {
    dir = sessionDirectory(sessionIdStr)
  }
  // The session's own folder is previewable even where it is hidden
  // 预览走 previewRead：agent 写到 ~/.xxx、~/Library 的文件也要能看，home 外仍拒
  return computerFiles.previewRead(file)
}

module.exports = {
  isDevaSession,
  sessionId,
  rawId,
  available,
  personas,
  defaultPersona,
  DEFAULT_PERSONA_ID,
  listMetas,
  sessionRows,
  readMessages,
  sessionDetail,
  sessionDirectory,
  readFile,
  READONLY_CAPS,
  DEVA_HOME,
  CHATS_DIR,
}

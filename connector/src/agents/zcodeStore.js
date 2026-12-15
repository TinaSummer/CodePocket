/**
 * ZCode session store — read-only history from ~/.zcode/cli/db/db.sqlite.
 *
 * Schema (verified): message(id, session_id, data JSON{role,...}, sequence),
 * part(id, message_id, data JSON{type,text,...}, sequence).
 * Part types: text / reasoning / tool (carries `state` instead of `text`) /
 * step-start / step-finish.
 *
 * This is the PRIMARY read path: no engine process, no runtime conflicts
 * (works while the desktop app holds the session), instant. The engine
 * (zcodeEngine.js) stays as a fallback.
 */
const fs = require('fs')
const os = require('os')
const path = require('path')

const computerFiles = require('./computerFiles')

const DB = path.join(os.homedir(), '.zcode', 'cli', 'db', 'db.sqlite')

function available() {
  try { return fs.statSync(DB).isFile() } catch { return false }
}

function openDb() {
  const { DatabaseSync } = require('node:sqlite')
  return new DatabaseSync(DB, { readOnly: true })
}

function isZcodeSession(id) {
  return typeof id === 'string' && id.startsWith('zcode:')
}

/**
 * What the user attached to a prompt (verified shape:
 * data.metadata.conversationInputIntent.attachments = [{ref, fileName, mime, bytes}]).
 * Only real user input counts — rows the runtime injects carry attachments too.
 *
 * A picture goes out as a `remote-image` carrying its `ref`: the phone shows a
 * chip first and asks for the bytes by that ref (readFile) to show the picture
 * again in the history.
 */
function userAttachments(info) {
  const origin = info.semantics && info.semantics.origin
  if (origin && origin !== 'real_user') return []
  const intent = info.metadata && info.metadata.conversationInputIntent
  const list = intent && Array.isArray(intent.attachments) ? intent.attachments : []
  return listedAttachments(list)
}

/** ZCode's record of attachments ([{ref, fileName, mime, bytes}]) as the phone lists them. */
function listedAttachments(list) {
  return list.slice(0, 9).map(a => {
    const name = (a && typeof a.fileName === 'string' && a.fileName) || '附件'
    const mime = String((a && a.mime) || '').toLowerCase()
    const file = { filename: name, mimeType: mime, size: (a && a.bytes) || 0 }
    return mime.startsWith('image/') ? { ...file, type: 'remote-image', path: String((a && a.ref) || '') } : { ...file, type: 'file' }
  })
}

function userAttachmentNames(info) {
  return userAttachments(info).map(a => a.filename)
}

/**
 * Newest `limit` rows in chronological order, paged with the hub contract:
 * page.nextBeforeSeq is the cursor for the next-older page (`beforeSeq` →
 * rows with a lower sequence), so consecutive pages never overlap.
 */
function readMessages(sessionId, limit, beforeSeq) {
  const raw = String(sessionId).replace(/^zcode:/, '')
  const size = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50
  let db
  try {
    db = openDb()
  } catch { return null }

  try {
    // Newest-first window; the extra row tells whether an older page exists
    const windowStmt = db.prepare(
      `SELECT id, data, sequence FROM message WHERE session_id = ? AND sequence < ? ORDER BY sequence DESC LIMIT ${size + 1}`
    )
    const partStmt = db.prepare(
      'SELECT data FROM part WHERE message_id = ? ORDER BY sequence'
    )
    const out = []
    let hasMore = false
    let next = Number.isInteger(beforeSeq) ? beforeSeq : Number.MAX_SAFE_INTEGER
    // A window whose rows are all hidden must not end paging as an empty page
    do {
      const rows = windowStmt.all(raw, next)
      hasMore = rows.length > size
      if (hasMore) rows.pop()
      rows.reverse()
      if (rows.length) next = rows[0].sequence
      for (const m of rows) {
        const info = safeJson(m.data) || {}
        // Skip injected environment/system contexts
        const meta = info.metadata || {}
        if (meta.runtimeMessage && meta.runtimeMessage.source === 'environment') continue

        const parts = partStmt.all(m.id).map(p => safeJson(p.data) || {})
        const blocks = []
        for (const p of parts) {
          if (p.synthetic === true) continue  // system prompts / token counters
          if (p.type === 'tool') {
            // Tool parts carry `state` instead of `text`
            if (p.callID) blocks.push(...toolBlocks(p))
            continue
          }
          if (typeof p.text !== 'string' || !p.text.trim()) continue
          if (p.type === 'reasoning') blocks.push({ type: 'thinking', text: p.text })
          else if (p.type === 'text') blocks.push({ type: 'text', text: p.text })
          // step-start / step-finish carry no display text
        }
        const at = info.time && info.time.created
        const isUser = info.role === 'user'
        const attached = isUser ? userAttachments(info) : []
        if (!blocks.length && !attached.length) continue
        // Hub ground truth (verified): user content = {type:'text', text, attachments}.
        // A picture comes back as an attachment (the phone fetches its bytes by
        // ref); a file is only named here, its bytes are not in the store.
        const userText = isUser ? blocks.filter(b => b.type === 'text').map(b => b.text).join('\n') : ''
        const fileNames = attached.filter(a => a.type !== 'remote-image').map(a => `📎 ${a.filename}`)
        out.push({
          id: m.id,
          createdAt: at || Date.now(),
          invokedAt: at || null,
          status: 'completed',
          content: {
            role: isUser ? 'user' : 'agent',
            content: isUser
              ? { type: 'text', text: [userText, ...fileNames].filter(Boolean).join('\n'), attachments: attached }
              : { type: 'output', data: { type: 'assistant', message: { content: blocks } } },
          },
        })
      }
    } while (!out.length && hasMore)
    return { messages: out, page: { hasMore, nextBeforeSeq: hasMore ? next : null } }
  } catch {
    return null
  } finally {
    try { db.close() } catch {}
  }
}

// ── ZCode's queue: what the user sent that is taken but not written yet ──
//
// A message that arrives while an answer is running waits in the queue
// (table session_input), and becomes a message row only when that answer ends
// (measured: sent 22:06, written 22:42). Until then the store has no row for
// it, so every refresh from the phone dropped the bubble, and nothing said it
// was waiting.
//
// A queue row is `admitted` until ZCode makes it a message (`promoted`) or
// drops it (`cancelled`, `discarded`) — the only four states its schema
// allows. Most rows are the user's own messages (`sendText`, typed in the
// desktop or sent from a phone). What the runtime queues for itself — a
// background notification, a goal — waits in the same queue: it is not
// shown, but it counts when ZCode compares its queue with a list of ids.
const MAX_QUEUED_ROWS = 50
const QUEUED_ASKED = 100   // more than are listed: an empty row takes a slot, and is dropped below

/**
 * The session's queue rows that are still waiting, oldest first:
 * { id, kind, payload, time_created } — the user's and the runtime's own.
 */
function queued(sessionId, limit = QUEUED_ASKED) {
  const raw = String(sessionId).replace(/^zcode:/, '')
  let db
  try {
    db = openDb()
  } catch { return [] }

  try {
    let rows
    try {
      rows = db.prepare(
        "SELECT id, kind, payload, time_created FROM session_input WHERE session_id = ? AND status = 'admitted' ORDER BY admitted_sequence LIMIT " + limit
      ).all(raw)
    } catch {
      return []   // a ZCode that has no queue table
    }
    return rows
  } finally {
    try { db.close() } catch {}
  }
}

/** Of those, the user's own messages that have something in them. */
function listed(queue) {
  const out = []
  for (const r of queue) {
    if (r.kind && r.kind !== 'sendText') continue   // what the runtime queued for itself
    const payload = safeJson(r.payload)
    const text = payload && typeof payload.text === 'string' ? payload.text : ''
    const attached = payload && Array.isArray(payload.attachments) ? payload.attachments : []
    if (!text.trim() && !attached.length) continue   // nothing in it
    out.push({ id: r.id, payload, time_created: r.time_created })
  }
  return out
}

/**
 * The waiting messages of a session, oldest first, in the hub's shape for a
 * queued user message (invokedAt null), which the phone counts as queued.
 * Each carries the id a command about that one message names it by.
 */
function queuedInputs(sessionId) {
  return listed(queued(sessionId)).slice(0, MAX_QUEUED_ROWS).map(({ id, payload, time_created }) => {
    const text = payload && typeof payload.text === 'string' ? payload.text : ''
    const attached = payload && Array.isArray(payload.attachments) ? listedAttachments(payload.attachments) : []
    return {
      id: `queued_${id}`,
      queueItemId: id,
      createdAt: time_created || Date.now(),
      invokedAt: null,
      status: 'pending',
      content: {
        role: 'user',
        // The text as it was sent (a file sent along is named in it already)
        content: { type: 'text', text, attachments: attached },
      },
    }
  })
}

/** Ids of everything waiting in the session's queue, oldest first — what ZCode compares a list of held ids with. */
function queuedIds(sessionId) {
  return queued(sessionId, 500).map(q => q.id)
}

/** Is this one of the waiting messages? — whether there is still one for a command to act on. */
function isQueued(sessionId, queueItemId) {
  return typeof queueItemId === 'string' && listed(queued(sessionId)).some(q => q.id === queueItemId)
}

// ── is a session answering right now ──
//
// The task index says with task_status how a turn *ended* ('completed',
// 'error', 'interrupted') while the next one is already running — never
// 'running' on this ZCode — so the conversation store is asked instead. A
// turn's rows are contiguous, each agent row getting its completion time when
// its step ends: a session is answering unless its newest row is an agent row
// that has one. Checked against ZCode's own turn table over every session
// here (501 of 504 probes; the rest are one-second boundaries, and the seconds
// between a message being written and its turn starting).
const FRESH_MESSAGE_MS = 15 * 1000          // a message just written: its turn is about to start
const STALE_STEP_MS = 30 * 60 * 1000        // an agent row that never got its completion time: the runtime was killed mid-step

/** ZCode's ids (without the "zcode:" prefix) of the sessions answering right now. One scan of the store. */
function answeringSessions(now = Date.now()) {
  let db
  try {
    db = openDb()
  } catch { return new Set() }

  try {
    let rows
    try {
      rows = db.prepare(
        'SELECT m.session_id AS session_id, m.data AS data FROM message m JOIN (SELECT session_id, MAX(sequence) AS sequence FROM message GROUP BY session_id) newest ON newest.session_id = m.session_id AND newest.sequence = m.sequence'
      ).all()
    } catch {
      return new Set()
    }
    const out = new Set()
    for (const r of rows) {
      const info = safeJson(r.data)
      const time = info && info.time
      if (!time || !time.created) continue
      const age = now - time.created
      if (info.role === 'assistant') {
        if (!time.completed && age < STALE_STEP_MS) out.add(r.session_id)
      } else if (info.role === 'user' && age < FRESH_MESSAGE_MS) {
        out.add(r.session_id)
      }
    }
    return out
  } finally {
    try { db.close() } catch {}
  }
}

// Tool payloads can be huge (file contents, command output) — keep the same cap
// the connector applies to hub tool payloads so mobile refreshes stay small.
const TOOL_TEXT_MAX = 600
function clip(s) {
  return s.length > TOOL_TEXT_MAX
    ? `${s.slice(0, TOOL_TEXT_MAX)}\n…(已省略 ${s.length - TOOL_TEXT_MAX} 字符)`
    : s
}

/**
 * tool part → the tool_use / tool_result block pair the miniprogram already
 * renders for claude and codex sessions. The result is only present once the
 * call has settled (status running/pending → the card stays "running").
 * Verified part shape: { type:'tool', callID, tool, state:{status,input,output,error} }.
 */
function toolBlocks(p) {
  const st = p.state || {}
  let input = st.input
  if (typeof input === 'string') { try { input = JSON.parse(input) } catch { input = {} } }
  if (!input || typeof input !== 'object' || Array.isArray(input)) input = {}
  const slimInput = {}
  for (const [k, v] of Object.entries(input)) slimInput[k] = typeof v === 'string' ? clip(v) : v

  const blocks = [{ type: 'tool_use', id: p.callID, name: p.tool || 'Tool', input: slimInput }]
  if (st.status !== 'running' && st.status !== 'pending') {
    const isError = st.status === 'error'
    let text = typeof st.output === 'string' ? st.output : ''
    if (!text && isError && st.error) text = typeof st.error === 'string' ? st.error : JSON.stringify(st.error)
    blocks.push({ type: 'tool_result', tool_use_id: p.callID, content: clip(text), is_error: isError })
  }
  return blocks
}

/**
 * Return the workspace directory recorded for a session in ZCode's SQLite DB,
 * or null if unavailable. Used by zcodeLive so RPCs (attachmentBeginV4,
 * sendConversationCommandV4, subscribeConversationV4) pass the session's own
 * workspacePath instead of the bridge's default workspace (which triggers
 * project.session-lineage-invalid when the session belongs to another project).
 */
function sessionDirectory(sessionId) {
  if (!available()) return null
  const raw = String(sessionId || '').replace(/^zcode:/, '')
  if (!raw) return null
  let db
  try {
    db = openDb()
    const row = db.prepare('SELECT directory FROM session WHERE id = ?').get(raw)
    return (row && typeof row.directory === 'string' && row.directory) || null
  } catch {
    return null
  } finally {
    try { db && db.close() } catch {}
  }
}

// ── files for the phone: the 预览 button on a tool card, and pictures the user sent ──

/** Largest file a preview hands out; on the wire it travels as base64 (× 4/3). */
const FILE_MAX_BYTES = 10 * 1024 * 1024

function refuse(status, message) {
  return Object.assign(new Error(message), { status })
}

/**
 * A file in the shape of the hub's GET /api/sessions/:id/file:
 * { filename, content: base64 }. The path comes from a tool input: an
 * absolute one is taken as it is, a relative one is resolved against the
 * session's folder. Rejects with { status, message } meant for the phone.
 *
 * Boundary — the same one as every other agent's preview (computerFiles):
 * under home, and nothing hidden. Plus the session's own folder, which ZCode
 * keeps hidden (~/.zcode/workspace/…) for chats started without a project;
 * a dot-prefixed entry inside it (.env) is still refused.
 */
async function readFile(sessionId, requested) {
  if (typeof requested === 'string' && requested.startsWith('zcode-artifact://')) return readArtifact(requested)
  if (typeof requested !== 'string' || !requested.trim()) throw refuse(400, '缺少文件路径')
  let file = requested
  // ~/… 算绝对路径（previewRead 会展开它）；只有真相对路径才按会话目录解析
  const expanded = file.replace(/^~(?=$|[\\/])/, os.homedir())
  if (!path.isAbsolute(expanded)) {
    const dir = sessionDirectory(sessionId)
    if (!dir) throw refuse(400, '相对路径需要该会话的项目目录')
    file = path.resolve(dir, file)
  }
  // 预览走 previewRead（和 Deva / Codex / Claude 同一条边界）：home 下隐藏文件也放行——
  // ZCode 的 ~/.zcode/workspace/… 里的产物正是手机要看的；home 外仍拒。
  return computerFiles.previewRead(file)
}

// ── pictures the user sent from the phone ──
//
// ZCode keeps an upload in its artifact store as
// ~/.zcode/cli/artifacts/<sessionId>/<prefix>-<artifactId>.<ext> — a picture
// as a data URL inside a .txt. The message carries it as
// ref = "zcode-artifact://<sessionId>/<artifactId>", and that ref is what the
// phone asks for by to show the picture again in the history.

const ARTIFACTS_DIR = path.join(os.homedir(), '.zcode', 'cli', 'artifacts')
// The session segment starts with a letter or digit (a real id is "sess_…"), so it can never be ".."
const ARTIFACT_REF = /^zcode-artifact:\/\/([A-Za-z0-9][A-Za-z0-9_.-]{0,119})\/([A-Za-z0-9_.-]{1,160})$/
const EXT_OF_MIME = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp',
  'image/svg+xml': 'svg', 'image/heic': 'heic', 'image/heif': 'heif', 'application/pdf': 'pdf',
  'text/plain': 'txt', 'application/json': 'json', 'text/markdown': 'md', 'application/zip': 'zip',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'audio/mpeg': 'mp3',
}

/** { filename, content } of an uploaded attachment, by its ref. */
async function readArtifact(requested) {
  const m = ARTIFACT_REF.exec(requested)
  if (!m) throw refuse(400, '不是有效的附件引用')
  const dir = path.join(ARTIFACTS_DIR, m[1])
  let names
  try { names = await fs.promises.readdir(dir) } catch { names = [] }
  const id = m[2]
  const hit = names.find(n => n === id || n.startsWith(id + '.') || n.replace(/\.[^.]+$/, '').endsWith('-' + id))
  if (!hit) throw refuse(404, '附件已不在电脑上')
  let buf
  try { buf = await fs.promises.readFile(path.join(dir, hit)) } catch (e) {
    throw refuse(500, `无法读取附件：${e.message}`)
  }
  let filename = hit
  // An upload is stored as a data URL ("data:image/jpeg;base64,…"): unwrap
  // it, so the phone gets the picture's bytes and type, not the .txt wrapper
  if (buf.subarray(0, 5).toString('latin1') === 'data:') {
    const comma = buf.indexOf(44)
    const header = buf.subarray(5, comma < 0 ? 0 : comma).toString('latin1')
    const payload = buf.subarray(comma + 1)
    buf = /;base64$/i.test(header)
      ? Buffer.from(payload.toString('latin1'), 'base64')
      : Buffer.from(decodeURIComponent(payload.toString('utf8')))
    filename = `${id}.${EXT_OF_MIME[header.replace(/;base64$/i, '').toLowerCase()] || 'bin'}`
  }
  if (buf.length > FILE_MAX_BYTES) {
    throw refuse(413, `附件太大（${Math.round(buf.length / 1024 / 1024)} MB），预览上限 ${FILE_MAX_BYTES / 1024 / 1024} MB`)
  }
  return { filename, content: buf.toString('base64') }
}

function safeJson(s) {
  try { return JSON.parse(s) } catch { return null }
}

module.exports = { available, isZcodeSession, readMessages, queuedInputs, queuedIds, isQueued, answeringSessions, sessionDirectory, userAttachmentNames, userAttachments, readFile, FILE_MAX_BYTES, DB }

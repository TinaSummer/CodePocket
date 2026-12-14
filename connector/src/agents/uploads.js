/**
 * File uploads from the phone — the one route every agent shares.
 *
 * relay.uploadFile sends a file as base64 inside rest-requests. Anything past
 * a few hundred KB arrives in `parts` pieces and is put back together here: a
 * multi-megabyte frame would stall everything else on the socket.
 *
 * Where a finished file goes depends on the session:
 *   claude (hub)  the hub's own upload route — it stores the file and starts
 *                 the message with `@path`, which Claude Code reads itself
 *   deva          the desk's upload protocol (devaLive.upload)
 *   zcode, image  its attachment protocol (zcodeLive.upload)
 *   codex, and any other file
 *                 written under ~/.codepocket/uploads and named in the message
 *                 text (noteFor) — these agents open files by path themselves
 */
const fs = require('fs')
const os = require('os')
const path = require('path')

const codexRollout = require('./codexRollout')
const zcode = require('./zcodeIndex')
const deva = require('./devaIndex')
const devaLive = require('./devaLive')
const zcodeLive = require('./zcodeLive')

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024     // the hub's own ceiling
const MAX_PART_CHARS = 1024 * 1024            // one piece of base64, before it is decoded
const MAX_PARTS = 220                         // 512 KB pieces up to well past MAX_UPLOAD_BYTES
const PART_TTL_MS = 10 * 60 * 1000
const KEEP_DAYS = 7
const UPLOADS_DIR = path.join(os.homedir(), '.codepocket', 'uploads')

function ok(data) { return { status: 200, data } }
function err(status, message) { return { status, data: { error: message } } }

// ── pieces ──

// uploadId → { sessionId, filename, mimeType, total, chunks, received, at }
const partial = new Map()

function sweep(now) {
  for (const [id, u] of partial) if (now - u.at > PART_TTL_MS) partial.delete(id)
}

/** The fields of one upload request that every piece repeats; null when it is not one. */
function shape(body) {
  const content = body && typeof body.content === 'string' ? body.content : ''
  if (!content) return null
  return {
    filename: typeof body.filename === 'string' && body.filename.trim() ? body.filename.trim() : 'upload',
    mimeType: typeof body.mimeType === 'string' ? body.mimeType.trim().slice(0, 100) : '',
    content,
    total: Number.isInteger(body.parts) && body.parts > 1 ? body.parts : 1,
  }
}

const isImage = file => /^image\//i.test(file.mimeType)

/** Sessions whose files are written to disk and read by path instead of being handed over. */
const goesToInbox = (sessionId, file) =>
  codexRollout.isCodexSession(sessionId) || (zcode.isZcodeSession(sessionId) && !isImage(file))

// ── inbox ──

const safePart = s => String(s || '')
  .replace(/[/\\]/g, '_').replace(/\.\./g, '_').replace(/[\s\u0000-\u001f]+/g, '_')
  .replace(/[^A-Za-z0-9_.\-一-鿿]+/g, '_')

function readdirSafe(dir) {
  try { return fs.readdirSync(dir) } catch { return [] }
}

/** Uploads are a hand-off, not storage — drop week-old files. */
function prune() {
  const cutoff = Date.now() - KEEP_DAYS * 86400_000
  for (const session of readdirSafe(UPLOADS_DIR)) {
    const dir = path.join(UPLOADS_DIR, session)
    for (const name of readdirSafe(dir)) {
      const file = path.join(dir, name)
      try { if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file) } catch {}
    }
  }
}

/** Write a finished upload to disk; resolves its absolute path. */
function toInbox(sessionId, file, bytes) {
  const dir = path.join(UPLOADS_DIR, safePart(decodeURIComponent(String(sessionId))).slice(-80))
  fs.mkdirSync(dir, { recursive: true })
  const target = path.join(dir, `${Date.now()}-${safePart(file.filename).slice(0, 120)}`)
  fs.writeFileSync(target, bytes)
  prune()
  return target
}

/**
 * The lines that tell a path-reading agent where its attachments are. Only
 * inbox files are listed: hub sessions get `@path` from the hub itself, and
 * deva / zcode images travel inside their own protocols.
 */
function noteFor(sessionId, attachments) {
  const root = UPLOADS_DIR + path.sep
  const files = (Array.isArray(attachments) ? attachments : [])
    .map(a => (a && typeof a.path === 'string' && a.path.startsWith(root) ? a.path : ''))
    .filter(Boolean)
  if (!files.length) return ''
  return `（附件已保存到这台电脑，按路径读取）\n${files.map(f => `- ${f}`).join('\n')}`
}

/** Message text with the attachment note appended; file-only messages still say where the file is. */
function textWithNote(sessionId, text, attachments) {
  const note = noteFor(sessionId, attachments)
  if (!note) return typeof text === 'string' ? text : ''
  return [String(text || '').trim(), note].filter(Boolean).join('\n\n')
}

/** Attachments split into the ones an agent protocol carries and the inbox files the text names. */
function splitInbox(attachments) {
  const root = UPLOADS_DIR + path.sep
  const native = []
  const inbox = []
  for (const a of Array.isArray(attachments) ? attachments : []) {
    if (a && typeof a.path === 'string' && a.path.startsWith(root)) inbox.push(a)
    else native.push(a)
  }
  return { native, inbox }
}

// ── the route ──

/**
 * POST /api/sessions/:id/upload.
 *   {status, data}  answered here
 *   {forward: body} a hub session — hand the (reassembled) body to the hub's route
 *   null            not an upload
 */
async function handle(method, p, body) {
  if (method !== 'POST') return null
  const m = /^\/api\/sessions\/([^/]+)\/upload$/.exec(p)
  if (!m) return null
  const sessionId = decodeURIComponent(m[1])

  let file = shape(body)
  if (!file) return err(400, 'filename and content are required')
  if (file.content.length > MAX_PART_CHARS) return err(413, '上传分片过大')

  if (file.total > 1) {
    if (file.total > MAX_PARTS) return err(413, `文件太大，单个文件上限 ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`)
    const uploadId = typeof body.uploadId === 'string' ? body.uploadId.slice(0, 80) : ''
    if (!uploadId) return err(400, 'uploadId is required')
    sweep(Date.now())
    let u = partial.get(uploadId)
    if (!u) {
      u = { sessionId, filename: file.filename, mimeType: file.mimeType, total: file.total, chunks: new Array(file.total), received: 0 }
      partial.set(uploadId, u)
    }
    if (u.sessionId !== sessionId || u.total !== file.total) return err(400, '上传已失效，请重新发送')
    const part = body.part
    if (!Number.isInteger(part) || part < 0 || part >= file.total) return err(400, 'part is out of range')
    if (u.chunks[part] === undefined) u.received++
    u.chunks[part] = file.content
    u.at = Date.now()
    if (u.received < u.total) return ok({ received: u.received, total: u.total })
    partial.delete(uploadId)
    file = { filename: u.filename, mimeType: u.mimeType, content: u.chunks.join('') }
  }

  const bytes = Buffer.from(file.content, 'base64')
  if (!bytes.length) return err(400, '上传内容为空')
  if (bytes.length > MAX_UPLOAD_BYTES) return err(413, `文件太大，单个文件上限 ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`)

  if (goesToInbox(sessionId, file)) return ok({ path: toInbox(sessionId, file, bytes) })
  if (zcode.isZcodeSession(sessionId)) {
    return zcodeLive.upload(sessionId, { fileName: file.filename, mime: file.mimeType, bytes })
      .then(filePath => ok({ path: filePath }), e => err(400, e.message))
  }
  if (deva.isDevaSession(sessionId)) {
    return devaLive.upload(file.filename, bytes, file.mimeType)
      .then(uid => ok({ path: devaLive.UPLOAD_PATH_PREFIX + uid }), e => err(502, e.message))
  }
  return { forward: { filename: file.filename, mimeType: file.mimeType, content: file.content } }
}

module.exports = {
  UPLOADS_DIR,
  MAX_UPLOAD_BYTES,
  handle,
  noteFor,
  textWithNote,
  splitInbox,
}

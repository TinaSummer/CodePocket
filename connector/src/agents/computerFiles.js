/**
 * Files on this computer, for the phone: what the「电脑文件」page lists and
 * opens, and the /file route of the agents that have no store to read through
 * (codex, deva).
 *
 * Boundary: real paths under the home directory only, and nothing hidden — a
 * path with a dot-prefixed segment (~/.ssh, .env) is neither listed nor read.
 * A read answers like the hub's and zcode's /file route:
 *   { success: true, data: { filename, content: base64 } }
 */
const fs = require('fs')
const os = require('os')
const path = require('path')

const MAX_BYTES = 10 * 1024 * 1024          // the same preview ceiling as zcodeStore
const MAX_ENTRIES = 2000
const MAX_EXISTS = 20                       // paths per existence check

function refuse(status, message) {
  const e = new Error(message)
  e.status = status
  return e
}

function home() {
  try { return fs.realpathSync(os.homedir()) } catch { return path.resolve(os.homedir()) }
}

/** True when the path (already relative to home) has a dot-prefixed segment. */
function hidden(rel) {
  return String(rel).split(/[\\/]+/).some(seg => seg.length > 1 && seg.startsWith('.'))
}

/** Is `real` a location the phone may see: under home, and not hidden. */
function allowed(real) {
  const rel = path.relative(home(), real)
  return !(rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) && !hidden(rel)
}

/**
 * The real path behind a phone-supplied path (~ allowed). Refuses anything
 * that is not under home or is hidden, and a path that does not exist.
 * `within` is a folder whose hidden state is forgiven: the session's own
 * folder (ZCode keeps it under ~/.zcode, a Claude project may live in a
 * dot-prefixed dir) — what the agent wrote there is what the phone previews.
 */
function locate(requested, within) {
  if (typeof requested !== 'string' || !requested.trim()) throw refuse(400, '缺少路径')
  const expanded = requested.trim().replace(/^~(?=$|[\\/])/, os.homedir())
  if (!path.isAbsolute(expanded)) throw refuse(400, '需要绝对路径')
  let real
  try { real = fs.realpathSync(path.resolve(expanded)) } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw refuse(404, '文件不存在（可能已被删除或移动）')
    throw refuse(500, `无法访问：${e.message}`)
  }
  if (!allowed(real) && !underFolder(real, within)) throw refuse(403, '只能访问 home 目录里非隐藏的文件')
  return real
}

/** True when `real` is under the folder `dir` (both absolute, after realpath) — hidden or not. */
function underFolder(real, dir) {
  if (typeof dir !== 'string' || !dir) return false
  let base
  try { base = fs.realpathSync(path.resolve(dir.replace(/^~(?=$|[\\/])/, os.homedir()))) } catch { return false }
  const rel = path.relative(base, real)
  return !(rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))
}

/** One folder: { path, parent, home, entries }, folders first. `parent` is '' at home. */
async function list(requested) {
  const dir = locate(requested)
  if (!(await fs.promises.stat(dir)).isDirectory()) throw refuse(400, '这是一个文件，不是文件夹')
  let dirents
  try { dirents = await fs.promises.readdir(dir, { withFileTypes: true }) } catch (e) {
    throw refuse(500, `无法读取文件夹：${e.message}`)
  }
  const entries = []
  for (const d of dirents) {
    if (d.name.startsWith('.')) continue
    const full = path.join(dir, d.name)
    // A symlink counts only where it really leads — a link out of home, or
    // into a hidden folder, stays invisible like its target
    let real, st
    try {
      real = fs.realpathSync(full)
      if (!allowed(real)) continue
      st = fs.statSync(real)
    } catch { continue }   // dangling link
    entries.push({ name: d.name, path: full, isDir: st.isDirectory(), size: st.size, mtime: Math.round(st.mtimeMs) })
    if (entries.length >= MAX_ENTRIES) break
  }
  entries.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name, 'zh-Hans-CN') : (a.isDir ? -1 : 1)))
  const h = home()
  return { path: dir, parent: dir === h ? '' : path.dirname(dir), home: h, entries }
}

/** { filename, content: base64 } of one file, up to MAX_BYTES. `within` — see locate(). */
async function read(requested, within) {
  const file = locate(requested, within)
  const st = await fs.promises.stat(file)
  if (!st.isFile()) throw refuse(400, '这是一个文件夹，不是文件')
  if (st.size > MAX_BYTES) {
    throw refuse(413, `文件太大（${Math.round(st.size / 1024 / 1024)} MB)，上限 ${MAX_BYTES / 1024 / 1024} MB`)
  }
  try { return { filename: path.basename(file), content: (await fs.promises.readFile(file)).toString('base64') } } catch (e) {
    throw refuse(500, `无法读取文件：${e.message}`)
  }
}

/**
 * A preview of a file the agent named — the hub already refused it as outside
 * the session's working directory, so what is left is a path somewhere else
 * under home. Hidden is forgiven here (not in the 电脑文件 browser): what an
 * agent wrote into ~/.cache, ~/Library/… is exactly what the phone wants to
 * see; the browser stays strict because there the user picks the path.
 */
async function previewRead(requested) {
  if (typeof requested !== 'string' || !requested.trim()) throw refuse(400, '缺少路径')
  const expanded = requested.trim().replace(/^~(?=$|[\\/])/, os.homedir())
  if (!path.isAbsolute(expanded)) throw refuse(400, '需要绝对路径')
  let real
  try { real = fs.realpathSync(path.resolve(expanded)) } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw refuse(404, '文件不存在（可能已被删除或移动）')
    throw refuse(500, `无法访问：${e.message}`)
  }
  const rel = path.relative(home(), real)
  const outside = rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)
  if (outside) throw refuse(403, '只能访问 home 目录里的文件')
  const st = await fs.promises.stat(real)
  if (!st.isFile()) throw refuse(400, '这是一个文件夹，不是文件')
  if (st.size > MAX_BYTES) {
    throw refuse(413, `文件太大（${Math.round(st.size / 1024 / 1024)} MB)，上限 ${MAX_BYTES / 1024 / 1024} MB`)
  }
  try { return { filename: path.basename(real), content: (await fs.promises.readFile(real)).toString('base64') } } catch (e) {
    throw refuse(500, `无法读取文件：${e.message}`)
  }
}

/**
 * Which of the given paths are files — { files: { path: true | false } }. A
 * file card on the phone is a guess made from tool output; this is what
 * confirms it before the card is shown. `raw` is a JSON array of paths, at
 * most MAX_EXISTS; anything malformed, missing or not a file is false. Only
 * existence is reported, so no boundary applies beyond that.
 */
// Set by agents/index.js once the stores are loaded: sessionId → working
// directory, so a relative path in an existence check is resolved against the
// session's folder — the same rule the stores' readFile follows. Without it a
// relative path ("poster/x.png" from a Deva write_file) is resolved against
// the daemon's cwd, never found, and the phone drops the card for good.
let directoryOf = () => ''
function setDirectoryResolver(fn) { directoryOf = fn || (() => '') }

/**
 * The absolute path behind a phone-supplied one, for an existence check only:
 * ~/… is expanded; a relative path is against `cwd` when one is known, else
 * against the daemon's cwd (where it will simply not be found). No boundary
 * applies — only "is there a file here" is answered.
 */
function resolveForExists(requested, cwd) {
  const expanded = requested.trim().replace(/^~(?=$|[\\/])/, os.homedir())
  if (path.isAbsolute(expanded)) return path.resolve(expanded)
  return path.resolve(cwd || process.cwd(), expanded)
}

async function exists(raw, sessionId) {
  let list
  try { list = JSON.parse(raw) } catch { throw refuse(400, 'paths should be a JSON array') }
  if (!Array.isArray(list)) throw refuse(400, 'paths should be a JSON array')
  const cwd = sessionId ? directoryOf(sessionId) : ''
  const files = {}
  for (const p of list.slice(0, MAX_EXISTS)) {
    if (typeof p !== 'string' || !p.trim()) continue
    try {
      const real = fs.realpathSync(resolveForExists(p, cwd))
      files[p] = fs.statSync(real).isFile()
    } catch { files[p] = false }
  }
  return { files }
}

/** {status, data} for a /api/fs route, or null when the path is not one of them. */
function handle(method, p, query = {}) {
  const route = p === '/api/fs/list' ? list
    : p === '/api/fs/read' ? read
    : p === '/api/fs/preview' ? previewRead
    : p === '/api/fs/exists' ? exists
    : null
  if (!route) return null
  if (method !== 'GET') return Promise.resolve({ status: 405, data: { error: 'method not allowed' } })
  const arg = p === '/api/fs/exists' ? query.paths : query.path
  return route(arg, query.session)
    .then(data => ({ status: 200, data: (p === '/api/fs/read' || p === '/api/fs/preview') ? { success: true, data } : data }))
    .catch(e => ({ status: e.status || 500, data: { error: e.message } }))
}

module.exports = {
  MAX_BYTES,
  list,
  read,
  previewRead,
  exists,
  handle,
  setDirectoryResolver,
  allowed,   // the boundary on its own, for a reader that resolves paths itself (zcodeStore)
  hidden,
}

/**
 * File preview — what the phone can do with a /file response.
 *
 * WeChat only opens images (wx.previewImage) and Office / PDF files
 * (wx.openDocument, official fileType values); agents mostly write code,
 * Markdown and config files. Those are shown as text in pages/file-preview.
 * The same goes for Claude sessions: their files arrive the same way, as base64.
 */

// wx.openDocument fileType 合法值（微信开放文档）
const DOCUMENT_EXTS = ['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'pdf']
const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg']

// Text handed to the viewer page is capped here: it travels through setData
// (at most 1 MB a call) and is rendered as one text node.
const TEXT_SHOW_MAX_BYTES = 200 * 1024
// A NUL this early means UTF-16, an executable, an archive — not text to read
const BINARY_SNIFF_BYTES = 1024
// …and so does this share of bytes that are not valid UTF-8 (compressed data
// that happens to start without a NUL)
const BINARY_BAD_SHARE = 0.3

function extOf(filename) {
  const name = String(filename || '')
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
}

function decodeBase64(b64) {
  return new Uint8Array(wx.base64ToArrayBuffer(b64))
}

// UTF-8 decoder that needs no TextDecoder (not available in every WeChat
// runtime). Anything invalid becomes U+FFFD, so a wrongly cut or corrupt tail
// never breaks the page.
function decodeUtf8(bytes) {
  let out = ''
  const n = bytes.length
  let i = 0
  while (i < n) {
    const b = bytes[i]
    let cp, need
    if (b < 0x80) { cp = b; need = 0 }
    else if ((b & 0xe0) === 0xc0) { cp = b & 0x1f; need = 1 }
    else if ((b & 0xf0) === 0xe0) { cp = b & 0x0f; need = 2 }
    else if ((b & 0xf8) === 0xf0) { cp = b & 0x07; need = 3 }
    else { out += '\ufffd'; i++; continue }
    if (i + need >= n) { out += '\ufffd'; break } // cut inside a character
    let ok = true
    for (let k = 1; k <= need; k++) {
      const c = bytes[i + k]
      if ((c & 0xc0) !== 0x80) { ok = false; break }
      cp = (cp << 6) | (c & 0x3f)
    }
    if (!ok || cp > 0x10ffff || (cp < 0x80 && need > 0) || (cp < 0x800 && need > 1) || (cp < 0x10000 && need > 2)) {
      out += '\ufffd'
      i++
      continue
    }
    out += cp < 0x10000 ? String.fromCharCode(cp) : String.fromCodePoint(cp)
    i += need + 1
  }
  return out
}

/**
 * The first BINARY_SNIFF_BYTES decide: a NUL, or too many bytes that are not
 * UTF-8 (the decoder emits one U+FFFD per bad byte). Text in a legacy
 * encoding stays text unless it is mostly non-ASCII — unreadable either way.
 */
function looksBinary(bytes) {
  const head = bytes.length > BINARY_SNIFF_BYTES ? bytes.subarray(0, BINARY_SNIFF_BYTES) : bytes
  for (let i = 0; i < head.length; i++) if (head[i] === 0) return true
  const text = decodeUtf8(head)
  let bad = 0
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 0xfffd) bad++
  return bad > head.length * BINARY_BAD_SHARE
}

function sizeLabel(bytes) {
  return bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} B`
}

/**
 * { text, note } for the viewer, or null when the bytes are not text.
 * Only the first TEXT_SHOW_MAX_BYTES are decoded; `note` says so.
 */
function textOf(b64) {
  // cut base64 on a 4-character boundary (3 bytes) so it stays valid
  const maxChars = Math.ceil(TEXT_SHOW_MAX_BYTES / 3) * 4
  const head = b64.length > maxChars ? b64.slice(0, maxChars) : b64
  const bytes = decodeBase64(head)
  if (looksBinary(bytes)) return null

  let text = decodeUtf8(bytes)
  const truncated = head.length < b64.length
  // the cut may land inside a multi-byte character
  if (truncated && text.charCodeAt(text.length - 1) === 0xfffd) text = text.slice(0, -1)
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1) // BOM
  text = text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ')

  let note = ''
  if (truncated) {
    const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
    note = `文件较大（${sizeLabel(Math.floor(b64.length * 3 / 4) - pad)}），仅显示前 ${sizeLabel(bytes.length)}`
  } else if (!text.length) {
    note = '文件是空的'
  }
  return { text, note, truncated }
}

/**
 * What to show for a /file response's data ({ filename, content: base64 }):
 *   { kind: 'image' | 'document', tempPath }   — a WeChat viewer takes it
 *   { kind: 'text', text, note }               — the built-in viewer
 *   { kind: 'unsupported', message }           — nothing on the phone can show it
 * Never throws for a file the phone cannot handle.
 */
function prepare(data) {
  const filename = String((data && data.filename) || 'file')
  const content = String((data && data.content) || '')
  const ext = extOf(filename)
  const isImage = IMAGE_EXTS.indexOf(ext) >= 0
  const isDocument = DOCUMENT_EXTS.indexOf(ext) >= 0
  if (isImage || isDocument) {
    if (!content) return { kind: 'unsupported', message: '文件是空的' }
    const safeName = filename.replace(/[\\/:*?"<>|]/g, '_')
    const tempPath = `${wx.env.USER_DATA_PATH}/${Date.now()}_${safeName}`
    wx.getFileSystemManager().writeFileSync(tempPath, wx.base64ToArrayBuffer(content))
    return isImage ? { kind: 'image', tempPath } : { kind: 'document', tempPath, ext }
  }
  const text = textOf(content)
  if (!text) return { kind: 'unsupported', message: `微信无法直接打开 .${ext || '?'} 文件` }
  return { kind: 'text', text: text.text, note: text.note }
}

/**
 * The bytes of a /file answer as a file in the app's own storage — for the
 * formats prepare() cannot show, which can still be forwarded to a chat.
 * '' when the file is empty.
 */
function saveTemp(data) {
  const filename = String((data && data.filename) || 'file')
  const content = String((data && data.content) || '')
  if (!content) return ''
  const safeName = filename.replace(/[\\/:*?"<>|]/g, '_')
  const tempPath = `${wx.env.USER_DATA_PATH}/${Date.now()}_${safeName}`
  wx.getFileSystemManager().writeFileSync(tempPath, wx.base64ToArrayBuffer(content))
  return tempPath
}

module.exports = { prepare, saveTemp, textOf, decodeUtf8, looksBinary, TEXT_SHOW_MAX_BYTES }

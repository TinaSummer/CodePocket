/**
 * Opening, on the phone, a file that came from the computer as a /file answer
 * ({ filename, content: base64 }) — the same answer for every agent.
 *
 *   images            WeChat's image viewer (long-press saves it)
 *   Office / PDF      WeChat's document viewer
 *   text, code        the built-in viewer page (pages/file-preview)
 *   anything else     zip, dmg, … — nothing here renders them, but WeChat
 *                     takes the file: forwarded to a chat it can be kept, or
 *                     opened in another app
 */
const filePreview = require('./file-preview')

function extOf(filename) {
  const name = String(filename || '')
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/**
 * A format WeChat cannot open: offer to forward the file to a chat. The
 * share API only answers to a tap, so it is the dialog's button that calls it.
 */
function forwardToChat(data) {
  const tempPath = filePreview.saveTemp(data)
  if (!tempPath) {
    wx.showToast({ title: '文件是空的', icon: 'none' })
    return
  }
  const ext = extOf(data && data.filename)
  wx.showModal({
    title: '微信无法直接打开',
    content: `要把这个 ${ext ? '.' + ext : ''} 文件转发到微信聊天吗？转发后可以保存，或用其他应用打开。`,
    confirmText: '转发',
    success: (res) => {
      if (!res.confirm) return
      wx.shareFileMessage({
        filePath: tempPath,
        fileName: String((data && data.filename) || 'file'),
        fail: (err) => {
          const msg = String((err && err.errMsg) || '')
          if (!/cancel/i.test(msg)) wx.showToast({ title: '转发失败', icon: 'none' })
        },
      })
    },
  })
}

/** Show the file. `meta.path` is its path on the computer, for the viewer's header. */
function open(data, meta) {
  const info = meta || {}
  const file = filePreview.prepare(data)
  if (file.kind === 'image') {
    wx.previewImage({ urls: [file.tempPath], current: file.tempPath })
  } else if (file.kind === 'document') {
    wx.openDocument({
      filePath: file.tempPath,
      fileType: file.ext || undefined,
      fail: () => wx.showToast({ title: '无法打开文件', icon: 'none' }),
    })
  } else if (file.kind === 'text') {
    const app = getApp()
    app.filePreview = {
      name: (data && data.filename) || 'file',
      path: info.path || '',
      text: file.text,
      note: file.note,
    }
    wx.navigateTo({ url: '/pages/file-preview/file-preview' })
  } else {
    forwardToChat(data)
  }
}

/**
 * Why a file could not be fetched, in words: the hub's raw ENOENT line helps
 * nobody. Anything else is the server's own reason, as relay.js hands it over
 * — except what relay.js says itself for a link that is down or paused.
 */
function errorMessage(err) {
  const raw = String((err && err.message) || '')
  if (/ENOENT|no such file/i.test(raw)) return '文件已不在电脑上（可能被删除或移动）'
  if (/outside the working directory/i.test(raw)) return '文件在会话工作目录之外，读不到'
  if (raw === 'Request timeout') return '连接超时，请重试'
  return raw || '文件加载失败'
}

module.exports = { open, forwardToChat, errorMessage }

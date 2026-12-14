/**
 * 电脑文件 — the computer's folders on the phone.
 *
 * Opens on the session's working folder (the home folder when the session has
 * none) and reaches anything under home that is not hidden. Tapping a file
 * reads it on the computer and opens it here — images and Office / PDF in
 * WeChat's viewers, text in the viewer page, other formats forwarded to a
 * WeChat chat (see utils/file-open).
 */
const relay = require('../../utils/relay')
const fileOpen = require('../../utils/file-open')
const { formatSize, extOf } = require('../../utils/message-parser')

function dayLabel(ms) {
  if (!ms) return ''
  const d = new Date(ms)
  const pad = n => String(n).padStart(2, '0')
  const year = d.getFullYear() === new Date().getFullYear() ? '' : `${d.getFullYear()}-`
  return `${year}${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function folderName(path, home) {
  if (!path || path === home) return '主目录'
  return path.split(/[\\/]/).filter(Boolean).pop() || path
}

Page({
  data: {
    path: '',       // the folder being listed
    parent: '',     // '' at the home folder — no way up from there
    entries: [],
    loading: true,
    error: '',
  },

  onLoad(options) {
    this._sessionId = (options && options.sessionId) || ''
    this.open(options && options.path ? decodeURIComponent(options.path) : '')
  },

  onShow() {
    // A link that died while the page was in the background is brought back
    // before the first tap, not by it
    relay.ensureAlive()
  },

  /** Where to start: the folder given, else the session's working folder, else home. */
  async open(dirPath) {
    let target = dirPath
    if (!target && this._sessionId) {
      try {
        const detail = await relay.getSessionDetail(this._sessionId)
        const meta = detail && detail.session && detail.session.metadata
        if (meta && typeof meta.path === 'string' && meta.path) target = meta.path
      } catch {}
    }
    this.load(target || '~')
  },

  async load(dirPath) {
    this.setData({ loading: true, error: '' })
    try {
      const res = await relay.listComputerDir(dirPath)
      if (!res || !Array.isArray(res.entries)) throw new Error((res && res.error) || '无法读取文件夹')
      const home = res.home || ''
      const entries = res.entries.map(e => ({
        name: e.name,
        path: e.path,
        isDir: !!e.isDir,
        ext: e.isDir ? '' : (extOf(e.name).toUpperCase() || 'FILE'),
        sizeText: e.isDir ? '' : formatSize(e.size),
        timeText: dayLabel(e.mtime),
      }))
      this.setData({
        loading: false,
        path: res.path || '',
        parent: res.path === home ? '' : (res.parent || ''),
        entries,
      })
      wx.setNavigationBarTitle({ title: folderName(res.path, home) })
    } catch (e) {
      // The list on screen stays, so one unreadable folder is not a dead end
      this.setData({ loading: false, error: (e && e.message) || '无法读取文件夹' })
    }
  },

  onRetry() {
    this.load(this.data.path || '~')
  },

  onGoUp() {
    if (this.data.parent) this.load(this.data.parent)
  },

  onTapEntry(e) {
    const entry = this.data.entries[Number(e.currentTarget.dataset.index)]
    if (!entry) return
    if (entry.isDir) {
      this.load(entry.path)
      return
    }
    this.readFile(entry)
  },

  async readFile(entry) {
    if (this._busy) return
    this._busy = true
    wx.showLoading({ title: '正在读取', mask: true })
    try {
      const res = await relay.readComputerFile(entry.path)
      wx.hideLoading()
      if (!res || !res.success || !res.data) throw new Error((res && res.error) || '文件读取失败')
      fileOpen.open(res.data, { path: entry.path })
    } catch (e) {
      wx.hideLoading()
      wx.showToast({ title: fileOpen.errorMessage(e), icon: 'none', duration: 2500 })
    } finally {
      this._busy = false
    }
  },
})

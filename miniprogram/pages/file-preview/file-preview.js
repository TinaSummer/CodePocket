/**
 * 文件预览 — 文本 / 代码 / Markdown 查看页。
 *
 * 微信的 wx.openDocument 只认 Office 和 PDF，代码、Markdown、配置文件都在这里看。
 * 内容经 getApp().filePreview 传入（和 chatPrefill 同样的做法）：几 KB 到 200 KB 的
 * 文本放在页面参数里太长。
 *
 * .md / .markdown：用对话页同一个解析器（utils/markdown）渲染标题 / 列表 / 表格 /
 * 代码块 / 行内粗体和 code，看到的是排版而不是 ## 和 ** 符号；其他文本仍是等宽原样。
 */
const { parseMarkdown, setNight } = require('../../utils/markdown')

const MD_EXT = /^(md|markdown|mdown|mkd)$/i

function extOf(name) {
  const s = String(name || '')
  const dot = s.lastIndexOf('.')
  return dot >= 0 ? s.slice(dot + 1).toLowerCase() : ''
}

Page({
  data: {
    failed: false,
    name: '',
    path: '',
    text: '',
    note: '',
    isMd: false,
    segments: [],
  },

  onLoad() {
    const app = getApp()
    const payload = app.filePreview
    delete app.filePreview
    // Reached without a fresh payload (分享、重启后回到这一页): nothing to show
    if (!payload || typeof payload.text !== 'string') {
      this.setData({ failed: true })
      return
    }
    this._text = payload.text
    const name = payload.name || ''
    const isMd = MD_EXT.test(extOf(name))
    wx.setNavigationBarTitle({ title: name || '文件预览' })
    // 这一页永远是白底（不跟缪斯 / 暗夜换肤），内联 code / 表格用浅色版
    setNight(false)
    this.setData({
      name,
      path: payload.path || '',
      text: isMd ? '' : payload.text,
      note: payload.note || '',
      isMd,
      segments: isMd ? parseMarkdown(payload.text) : [],
    })
  },

  // 长按选中只能复制一段，这里一次复制全部（已显示的）内容——复制的始终是原文
  onCopyText() {
    wx.setClipboardData({ data: this._text || '' })
  },

  // 路径复制出来，方便贴回对话
  onCopyPath() {
    wx.setClipboardData({ data: this.data.path })
  },

  // Markdown 里的代码块：单独复制这一段（不带 ``` 围栏）
  onCopyCode(e) {
    const idx = Number(e.currentTarget.dataset.idx)
    const seg = (this.data.segments || [])[idx]
    if (seg && seg.type === 'code') wx.setClipboardData({ data: seg.text || '' })
  },
})

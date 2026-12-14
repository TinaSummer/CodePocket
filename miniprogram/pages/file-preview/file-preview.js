/**
 * 文件预览 — 文本 / 代码查看页。
 *
 * 微信的 wx.openDocument 只认 Office 和 PDF，代码、Markdown、配置文件都在这里看。
 * 内容经 getApp().filePreview 传入（和 chatPrefill 同样的做法）：几 KB 到 200 KB 的
 * 文本放在页面参数里太长。
 */
Page({
  data: {
    failed: false,
    name: '',
    path: '',
    text: '',
    note: '',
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
    wx.setNavigationBarTitle({ title: payload.name || '文件预览' })
    this.setData({ name: payload.name || '', path: payload.path || '', text: payload.text, note: payload.note || '' })
  },

  // 长按选中只能复制一段，这里一次复制全部（已显示的）内容
  onCopyText() {
    wx.setClipboardData({ data: this._text || '' })
  },

  // 路径复制出来，方便贴回对话
  onCopyPath() {
    wx.setClipboardData({ data: this.data.path })
  },
})

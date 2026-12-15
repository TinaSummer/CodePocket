// 缪斯列表预览：假数据覆盖 进行中 / 待审批 / 多 agent / 带摘要 / 纯路径 / 停止态
// 字段和 pages/index 的 mapSession 输出对齐
const SESSIONS = [
  { id: 's1', name: '重构认证模块', path: '~/work/codepocket', agent: 'Claude', badgeClass: 'badge-agent',
    active: true, canStop: true, summary: '正在将 JWT 认证迁移到 session-based 方案，已经改完 login / logout，剩下中间件那层', pendingCount: 1, timeStr: '刚刚' },
  { id: 's2', name: '修复支付回调签名验证', path: '~/work/shop-api', agent: 'Codex', badgeClass: 'badge-codex',
    active: true, canStop: true, summary: 'Webhook 签名验证失败，复现了 timestamp 过期的分支', pendingCount: 0, timeStr: '5 分钟前' },
  { id: 's3', name: '给 ZCam 加 mouseDragScroll', path: '~/work/ZCam', agent: 'Deva', badgeClass: 'badge-deva',
    active: false, canResume: true, idle: true, summary: '', pendingCount: 0, timeStr: '2 小时前' },
  { id: 's4', name: '整理 Muse 设计规范', path: '', agent: 'ZCode', badgeClass: 'badge-zcode',
    active: false, canResume: true, summary: 'Assets.car 导出方案已解决，剩下的 659 个矢量图标可按需再渲染', pendingCount: 0, timeStr: '昨天' },
  { id: 's5', name: '读一下 lighthouse 的 nginx 配置', path: '~/ops/lighthouse', agent: 'Claude', badgeClass: 'badge-agent',
    active: false, canResume: false, summary: '', pendingCount: 0, timeStr: '3 天前' },
]

Page({
  data: {
    active: SESSIONS.filter((s) => s.active),
    recent: SESSIONS.filter((s) => !s.active),
    editing: false,
    selectedIds: [],
  },

  onBack() {
    wx.navigateBack().catch(() => wx.redirectTo({ url: '/pages/muse-preview/muse-preview' }))
  },

  onOpen() { wx.showToast({ title: '预览页没有真实会话', icon: 'none' }) },
  onStop() { wx.showToast({ title: '已发送停止（假）', icon: 'none' }) },
  onResume() { wx.showToast({ title: '已发送恢复（假）', icon: 'none' }) },
  // ── 新建会话弹窗：目录列表走真实 /api/fs/list，启动是假的 ──
  onNewSession() {
    const { PROVIDERS } = require('../../utils/providers')
    const providers = Object.keys(PROVIDERS).filter(k => PROVIDERS[k].spawn !== false && k !== 'dsh').map(k => PROVIDERS[k])
    const pick = providers[0]
    this.setData({
      showNewSession: true, providers, newSessionProvider: pick.key, currentProviderLabel: pick.label,
      personas: [{ id: 'xiaomajiang', name: '小码酱' }], newSessionPersona: 'xiaomajiang',
      newSessionDir: '', dirEntries: [], dirLoading: false, dirError: '', _currentDir: '',
    })
    this._loadDir('~')
  },
  onPickProvider(e) {
    const key = e.currentTarget.dataset.key
    const pick = this.data.providers.find(p => p.key === key)
    this.setData({ newSessionProvider: key, currentProviderLabel: pick.label, personas: key === 'deva' ? [{ id: 'xiaomajiang', name: '小码酱' }] : [], newSessionPersona: key === 'deva' ? 'xiaomajiang' : '' })
  },
  onPickPersona(e) { this.setData({ newSessionPersona: e.currentTarget.dataset.id }) },
  onInputNewDir(e) { this.setData({ newSessionDir: e.detail.value }) },
  onCancelNewSession() { this.setData({ showNewSession: false }) },
  async _loadDir(dirPath) {
    this.setData({ dirLoading: true, dirError: '' })
    const relay = require('../../utils/relay')
    try {
      const res = await relay.listDir(dirPath)
      this.setData({ dirEntries: res.entries || [], dirLoading: false, newSessionDir: res.path, _currentDir: res.path })
    } catch (e) {
      this.setData({ dirEntries: [], dirLoading: false, dirError: e.message || '无法加载目录' })
    }
  },
  onLoadDir() { const d = this.data.newSessionDir.trim(); if (d) this._loadDir(d) },
  onTapDirEntry(e) { const { path } = e.currentTarget.dataset; this.setData({ newSessionDir: path }); this._loadDir(path) },
  onGoParentDir() {
    const cur = this.data._currentDir || this.data.newSessionDir.trim()
    if (!cur) return
    const parts = cur.split(/[\\/]/).filter(Boolean)
    const parent = '/' + parts.slice(0, -1).join('/') || '/'
    this.setData({ newSessionDir: parent }); this._loadDir(parent)
  },
  onConfirmNewSession() {
    this.setData({ showNewSession: false })
    wx.showToast({ title: '预览页不启动会话', icon: 'none' })
  },
  noop() {},

  // 长按进编辑态（和真列表一样），再点「取消」退出
  onLongPress() {
    if (this.data.editing) return
    this.setData({ editing: true })
    wx.showToast({ title: '编辑态，点行可多选', icon: 'none' })
  },

  onToggleSelect(e) {
    const { id } = e.currentTarget.dataset
    const sel = this.data.selectedIds
    const next = sel.includes(id) ? sel.filter((x) => x !== id) : sel.concat([id])
    const mark = (list) => list.map((s) => ({ ...s, _selected: next.includes(s.id) }))
    this.setData({ selectedIds: next, active: mark(this.data.active), recent: mark(this.data.recent) })
  },
})

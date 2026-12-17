const relay = require('../../utils/relay')
const { normalizeProviders } = require('../../utils/providers')
const phoneActions = require('../../utils/phone-actions')
const hiddenSessions = require('../../utils/hidden-sessions')

// Resolved per call: the relay address can change (设置 → Relay 地址) while this page is alive
function relayHttp() {
  return relay.getHttpUrl()
}

// Legacy admin login (long-press 版本 → paste RELAY_KEYS) keeps its key here —
// NOT in relay_key: that is the PAIRING key, and the relay only accepts
// keys.json entries for pairing. Overwriting it got the next re-pair rejected
// with invalid_key, after which relay.js wiped the pairing key and tokens.
const ADMIN_KEY_STORAGE = 'admin_key'

// Key for the /register/admin/* APIs: the pasted admin key, else the user's
// own key (the relay also honours admin-flagged user keys).
function adminCredential() {
  return wx.getStorageSync(ADMIN_KEY_STORAGE) || wx.getStorageSync('relay_key') || ''
}

const theme = require('../../utils/theme')
const PRESET_WALLPAPERS = theme.PRESET_WALLPAPERS

Page({
  // Phone-tool confirm modal (shared with chat/index; app.js does the dispatching)
  ...phoneActions.pageHandlers,

  data: {
    connected: false,
    linkRelayOnly: false,
    version: 'v2.7.7',
    wallpaperName: '缪斯',
    showWallpaperPicker: false,
    selectedWallpaper: 'muse',
    presetWallpapers: PRESET_WALLPAPERS,
    cardMode: false,
    showTroubleshoot: false,
    relayKey: '',
    isAdmin: false,
    showKeyManager: false,
    keyList: [],
    keyListLoading: false,
    relayUrlDisplay: '',
    hubAgents: 'Claude Code',
    // Sessions 「删除」 only hid on this phone (agents the computer can't delete for)
    hiddenCount: 0,
    isMuse: true,
    isNight: false,
    skinClass: 'muse',   // 'muse' | 'muse night' | ''
    phoneModal: { visible: false, actionId: '', tool: '', params: {} },
  },

  onShow() {
    const tabBar = this.getTabBar && this.getTabBar()
    if (tabBar) tabBar.setData({ activePage: 'settings', muse: theme.isMuse(), night: theme.isNight() })
    this._applySkin()
    this.setData({ connected: relay.isReady(), linkRelayOnly: relay.linkState() === 'relay', cardMode: theme.readCardStyle() })
    this.setData({ hiddenCount: hiddenSessions.count() })
    this._loadWallpaperName()
    this._checkAdmin()
    this._loadRelayUrlDisplay()
    this._loadHubAgents()
  },

  // Agents available on the connected computer (hub-reported; older hubs or
  // offline → claude-only, matching the previous hardcoded value)
  _loadHubAgents() {
    if (!relay.isConnected()) {
      this.setData({ hubAgents: 'Claude Code' })
      return
    }
    relay.getProviders()
      .then((data) => {
        const list = normalizeProviders(data).filter(p => p.available !== false)
        this.setData({ hubAgents: list.map(p => p.label).join(' · ') || 'Claude Code' })
      })
      .catch(() => this.setData({ hubAgents: 'Claude Code' }))
  },

  _loadRelayUrlDisplay() {
    const custom = wx.getStorageSync('custom_relay_url')
    if (custom) {
      // Truncate long URLs for display
      const display = custom.length > 24 ? custom.slice(0, 22) + '...' : custom
      this.setData({ relayUrlDisplay: display })
    } else {
      this.setData({ relayUrlDisplay: '' })
    }
  },

  onShowRelayConfig() {
    const current = wx.getStorageSync('custom_relay_url') || ''
    wx.showModal({
      title: 'Relay 地址',
      editable: true,
      content: current,
      placeholderText: 'wss://your-domain.com/ws',
      confirmText: '保存',
      cancelText: '取消',
      success: (res) => {
        if (!res.confirm) return
        const url = (res.content || '').trim()
        if (!url) {
          wx.removeStorageSync('custom_relay_url')
          this._loadRelayUrlDisplay()
          wx.showToast({ title: '已恢复默认地址', icon: 'none' })
          return
        }
        if (!/^wss?:\/\/.+/.test(url)) {
          wx.showToast({ title: '必须以 wss:// 或 ws:// 开头', icon: 'none' })
          return
        }
        wx.setStorageSync('custom_relay_url', url)
        this._loadRelayUrlDisplay()
        wx.showModal({
          title: '已保存',
          content: '需要重新配对才能生效,现在去配对吗?',
          confirmText: '去配对',
          cancelText: '稍后',
          success: (r) => {
            if (r.confirm) this.onReconnect()
          },
        })
      },
    })
  },

  _checkAdmin() {
    const key = adminCredential()
    if (!key) return
    // Get fresh wx.login code so relay can resolve openid and auto-promote admin
    wx.login({
      success: ({ code }) => {
        wx.request({
          url: `${relayHttp()}/register/admin/check`,
          method: 'POST',
          data: { key, code },
          success: (res) => {
            if (res.data?.isAdmin) this.setData({ isAdmin: true })
          },
        })
      },
      // If wx.login fails, fall back to legacy ADMIN_KEY path
      fail: () => {
        wx.request({
          url: `${relayHttp()}/register/admin/check`,
          method: 'POST',
          data: { key },
          success: (res) => {
            if (res.data?.isAdmin) this.setData({ isAdmin: true })
          },
        })
      },
    })
  },

  onShowAdminLogin() {
    wx.showModal({
      title: '管理员登录',
      editable: true,
      placeholderText: '粘贴 ADMIN_KEY',
      confirmText: '登录',
      cancelText: '取消',
      success: (res) => {
        if (!res.confirm) return
        const key = (res.content || '').trim()
        if (!key) return
        wx.request({
          url: `${relayHttp()}/register/admin/check`,
          method: 'POST',
          data: { key },
          success: (r) => {
            if (r.data?.isAdmin) {
              wx.setStorageSync(ADMIN_KEY_STORAGE, key)
              this.setData({ isAdmin: true })
              wx.showToast({ title: '已切换为管理员', icon: 'success' })
            } else {
              wx.showToast({ title: '该 Key 无管理员权限', icon: 'none' })
            }
          },
          fail: () => wx.showToast({ title: '网络错误', icon: 'none' }),
        })
      },
    })
  },

  _applySkin() {
    const skin = theme.skinClass()
    if (skin !== this.data.skinClass) this.setData({ skinClass: skin, isMuse: skin !== '', isNight: skin.indexOf('night') >= 0 })
    theme.applyNavBar()
  },
  _loadWallpaperName() {
    const wp = theme.readWallpaper()
    if (wp.type === 'preset') {
      this.setData({ wallpaperName: theme.presetName(wp.id), selectedWallpaper: wp.id })
    } else if (wp.type === 'custom') {
      this.setData({ wallpaperName: '自定义', selectedWallpaper: '__custom__' })
    }
    this._applySkin()
  },
  onReconnect() {
    this.onHideTroubleshoot()
    wx.redirectTo({ url: '/pages/setup/setup' })
  },

  onShowTroubleshoot() {
    this.setData({ showTroubleshoot: true, relayKey: wx.getStorageSync('relay_key') || '' })
  },

  onHideTroubleshoot() {
    this.setData({ showTroubleshoot: false })
  },

  onCopyKey() {
    wx.setClipboardData({ data: this.data.relayKey, success: () => wx.showToast({ title: '已复制', icon: 'success' }) })
  },

  onCopyCmd1() {
    wx.setClipboardData({ data: 'cat ~/.codepocket/config.json', success: () => wx.showToast({ title: '已复制', icon: 'success' }) })
  },

  onCopyCmd2() {
    wx.setClipboardData({ data: 'codepocket connect', success: () => wx.showToast({ title: '已复制', icon: 'success' }) })
  },

  // 「删除」在本机只是隐藏（agent 没有真删）：这里一键全部放回列表
  onRestoreHiddenSessions() {
    if (!this.data.hiddenCount) return
    hiddenSessions.clear()
    this.setData({ hiddenCount: 0 })
    wx.showToast({ title: '已恢复', icon: 'none' })
  },

  onToggleWallpaperPicker() {
    this.setData({ showWallpaperPicker: !this.data.showWallpaperPicker })
  },

  onSelectWallpaper(e) {
    const id = e.currentTarget.dataset.id
    if (id === 'muse') {
      // 缪斯是缺省：清掉存储即回到默认
      wx.removeStorageSync('chat_wallpaper')
    } else {
      wx.setStorageSync('chat_wallpaper', { type: 'preset', id })
    }
    this.setData({ selectedWallpaper: id, wallpaperName: theme.presetName(id) })
    theme.setMuse(id === theme.MUSE || id === theme.NIGHT)
    this._applySkin()
    const tabBar = this.getTabBar && this.getTabBar()
    if (tabBar) tabBar.setData({ muse: theme.isMuse(), night: theme.isNight() })
    wx.showToast({ title: '壁纸已更换', icon: 'none' })
  },

  onToggleCardMode() {
    const newMode = !this.data.cardMode
    wx.setStorageSync('chat_card_style', newMode ? '1' : '0')
    this.setData({ cardMode: newMode })
  },

  async onChooseCustomWallpaper() {
    const relay = require('../../utils/relay')
    try { await relay.ensurePrivacyAuthorize() } catch { return }
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album'],
      success: (res) => {
        const tempPath = res.tempFiles[0].tempFilePath
        const fs = wx.getFileSystemManager()
        const savedPath = `${wx.env.USER_DATA_PATH}/wallpaper_custom.jpg`
        try {
          // Copy to persistent user data dir
          fs.saveFileSync(tempPath, savedPath)
        } catch {
          fs.unlinkSync(savedPath)
          fs.saveFileSync(tempPath, savedPath)
        }
        wx.setStorageSync('chat_wallpaper', { type: 'custom', path: savedPath })
        this.setData({ selectedWallpaper: '__custom__', wallpaperName: '自定义' })
        theme.setMuse(false)
        this._applySkin()
        wx.showToast({ title: '壁纸已更换', icon: 'none' })
      },
    })
  },

  // ── Key Management (admin only) ──

  onShowKeyManager() {
    this.setData({ showKeyManager: true, keyListLoading: true, keyList: [] })
    const key = adminCredential()
    wx.request({
      url: `${relayHttp()}/register/admin/keys`,
      method: 'POST',
      data: { key },
      success: (res) => {
        if (res.data?.keys) {
          const sorted = res.data.keys.sort((a, b) => {
            if (a.revoked !== b.revoked) return a.revoked ? 1 : -1
            if (a.paired !== b.paired) return a.paired ? -1 : 1
            return (b.lastPairedAt || b.created) - (a.lastPairedAt || a.created)
          })
          this.setData({ keyList: sorted, keyListLoading: false })
        } else {
          this.setData({ keyListLoading: false })
          wx.showToast({ title: '加载失败', icon: 'none' })
        }
      },
      fail: () => {
        this.setData({ keyListLoading: false })
        wx.showToast({ title: '网络错误', icon: 'none' })
      },
    })
  },

  onHideKeyManager() {
    this.setData({ showKeyManager: false })
  },

  onRevokeKey(e) {
    const { id, name } = e.currentTarget.dataset
    wx.showModal({
      title: '禁用 Key',
      content: `确定禁用 ${name} 的 Key？该用户下次打开小程序会自动获得新 Key。`,
      success: (res) => {
        if (!res.confirm) return
        const key = adminCredential()
        wx.request({
          url: `${relayHttp()}/register/admin/revoke`,
          method: 'POST',
          data: { key, id },
          success: (res) => {
            if (res.data?.ok) {
              wx.showToast({ title: '已禁用', icon: 'success' })
              this.onShowKeyManager() // refresh
            } else {
              wx.showToast({ title: res.data?.error || '操作失败', icon: 'none' })
            }
          },
        })
      },
    })
  },

  onShowGuide() {
    // 教程只在配对页维护一份（含 Hub 启动、四种助手开法）；已配对的人进去是「已配对」态
    wx.navigateTo({ url: '/pages/setup/setup' })
  },

  onGoGuide() {
    wx.navigateTo({ url: '/pages/guide/guide' })
  },




  onCopyRunKey() {
    const key = wx.getStorageSync('relay_key') || 'YOUR_KEY'
    wx.setClipboardData({
      data: `codepocket --key ${key}`,
      success: () => wx.showToast({ title: '已复制', icon: 'success' }),
    })
  },

  onCopyGithub() {
    wx.setClipboardData({
      data: 'https://github.com/TinaSummer/CodePocket',
      success: () => wx.showToast({ title: '已复制链接', icon: 'success' }),
    })
  },
})

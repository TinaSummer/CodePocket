Component({
  data: {
    activePage: '',
    muse: false, // 缪斯壁纸：黑胶囊选中 + 黑/白图标（各 tab 页 onShow 传入）
    tabs: [
      { id: 'index', label: '对话', icon: '/assets/tab-chat.png',
        iconDark: '/assets/tab-muse-chat-dark.png', iconLight: '/assets/tab-muse-chat-light.png' },
      { id: 'settings', label: '设置', icon: '/assets/tab-settings.png',
        iconDark: '/assets/tab-muse-settings-dark.png', iconLight: '/assets/tab-muse-settings-light.png' }
    ]
  },
  methods: {
    switchTab(event) {
      const page = event.currentTarget.dataset.page
      if (page !== this.data.activePage) {
        wx.switchTab({ url: '/pages/' + page + '/' + page })
      }
    }
  }
})

App({
  onLaunch() {
    const relay = require('./utils/relay')
    const phoneActions = require('./utils/phone-actions')
    // Claude can call phone tools while ANY page is open: route each action to
    // the page on top. (Chat pages used to register themselves, so a call timed
    // out whenever the user was on the list or the settings page.)
    relay.onPhoneAction((msg) => phoneActions.dispatch(msg))

    const key = wx.getStorageSync('relay_key')
    if (key) {
      // Establish WebSocket connection early; relay.js onMessage handles
      // token saving and handleRelayMessage internally.
      // Frames go to whichever page registered its onWsEvent last (relay keeps
      // a single callback), so connection events — pair-error,
      // hub-disconnected — are handled by the pages themselves.
      relay.connect()
    }
  },
})

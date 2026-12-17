/**
 * Chat page — structured block rendering
 *
 * Each parsed message contains a `blocks` array with typed objects:
 *   - { type: 'text', text, segments }
 *   - { type: 'tool-call', toolId, name, input, inputDisplay, state, result, resultDisplay, expanded, diff, isError }
 *   - { type: 'permission', requestId, tool, input, questions, selectedAnswers }
 */

const { createParser, formatTime, isObject, generateId, unwrapEnvelope, extractToolResultText, normalizeAttachments, formatSize, extOf, noteProducedFile } = require('../../utils/message-parser')
const { PROVIDERS, DEFAULT_CAPS, SEND_MODES, providerOf, capsOf, kindLabel, getCachedProviders } = require('../../utils/providers')
const imageCache = require('../../utils/image-cache')
const phoneActions = require('../../utils/phone-actions')

// Create a parser instance for this page
const parser = createParser()

// How long an optimistic local_ bubble may survive reloads on which the server
// doesn't show it yet (ms). Beyond this the server is the source of truth.
const LOCAL_BUBBLE_TTL = 30000

/**
 * True when the server page already contains the message behind the optimistic
 * bubble. Best signal is the hub echoing our localId (on the raw server rows —
 * parsed messages don't carry it); agents that don't echo it (zcode) fall back
 * to a same-text user message that appeared after the newest message both
 * views share.
 */
function serverHasSend(prev, merged, raw, localMsg) {
  if (localMsg.localId && raw.some(m => m && m.localId === localMsg.localId)) return true
  let anchor = -1
  for (let i = prev.length - 2; i >= 0 && anchor < 0; i--) {
    if (!prev[i] || !prev[i].id || String(prev[i].id).startsWith('local_')) continue
    anchor = merged.findIndex(m => m && m.id === prev[i].id)
  }
  if (anchor < 0) {
    // No shared history in this page: only trust an exact match at the very end
    const tail = merged[merged.length - 1]
    return !!(tail && tail.role === 'user' && tail.text === localMsg.text)
  }
  for (let i = merged.length - 1; i > anchor; i--) {
    const m = merged[i]
    if (m && m.role === 'user' && m.text === localMsg.text) return true
  }
  return false
}

// Index of the optimistic bubble a server user-echo belongs to, or -1
function findLocalBubble(list, rawMsg, parsed) {
  for (let i = list.length - 1; i >= Math.max(0, list.length - 5); i--) {
    const m = list[i]
    if (!m || m.role !== 'user' || !String(m.id || '').startsWith('local_')) continue
    if ((m.localId && rawMsg.localId && m.localId === rawMsg.localId) || m.text === parsed.text) return i
  }
  return -1
}

// ── Page-specific utility functions ──

// Read file as base64, compatible with developer tools (http://tmp/) and real devices
function readFileAsBase64(filePath) {
  return new Promise((resolve, reject) => {
    if (filePath.startsWith('http://')) {
      // Developer tools uses http:// virtual paths
      wx.request({
        url: filePath,
        responseType: 'arraybuffer',
        success: (res) => resolve(wx.arrayBufferToBase64(res.data)),
        fail: reject,
      })
    } else {
      wx.getFileSystemManager().readFile({
        filePath,
        encoding: 'base64',
        success: (res) => resolve(res.data),
        fail: reject,
      })
    }
  })
}

const IMAGE_MAX_DIMENSION = 1600
const IMAGE_COMPRESS_THRESHOLD = 200 * 1024 // 200 KB
const IMAGE_SECOND_PASS_THRESHOLD = 400 * 1024 // 400 KB
const MAX_FILE_BYTES = 50 * 1024 * 1024 // the computer's own ceiling (hub and Deva)
// Files worth a card under the reply: pictures, documents, archives, media —
// and, when a command says it wrote them, text documents. Code stays behind
// the tool card's 预览: a coding turn touches too many files to card them all.
const MEDIA_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'heic', 'heif',
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
  'zip', 'tar', 'gz', 'tgz', '7z', 'rar', 'dmg', 'mp3', 'wav', 'm4a', 'mp4', 'mov', 'm4v', 'mkv']
const DOCUMENT_TEXT_EXTS = ['md', 'markdown', 'txt', 'csv', 'tsv', 'html', 'htm']
const MAX_FILE_CARDS = 6

function getImageInfoAsync(src) {
  return new Promise((resolve) => {
    wx.getImageInfo({
      src,
      success: (res) => resolve(res),
      fail: () => resolve(null),
    })
  })
}

function getFileSizeAsync(filePath) {
  return new Promise((resolve) => {
    try {
      wx.getFileSystemManager().getFileInfo({
        filePath,
        success: (res) => resolve(res.size || 0),
        fail: () => resolve(0),
      })
    } catch {
      resolve(0)
    }
  })
}

function compressImageAsync(opts) {
  return new Promise((resolve, reject) => {
    wx.compressImage({
      ...opts,
      success: (res) => resolve(res.tempFilePath),
      fail: reject,
    })
  })
}

// Compress large images before base64-encoding over WebSocket to avoid head-of-line blocking
async function compressImageIfNeeded(filePath, origSize = 0) {
  let size = origSize || await getFileSizeAsync(filePath)
  const info = await getImageInfoAsync(filePath)
  const width = info ? info.width : 0
  const height = info ? info.height : 0
  const maxDim = Math.max(width, height)

  const needsResize = maxDim > IMAGE_MAX_DIMENSION
  const needsCompress = needsResize || size > IMAGE_COMPRESS_THRESHOLD || size === 0
  if (!needsCompress) {
    return { path: filePath, size }
  }

  const opts = { src: filePath, quality: 75 }
  if (needsResize) {
    if (width >= height) opts.compressedWidth = IMAGE_MAX_DIMENSION
    else opts.compressedHeight = IMAGE_MAX_DIMENSION
  }

  try {
    let outPath = await compressImageAsync(opts)
    let outSize = await getFileSizeAsync(outPath)
    // Second pass with lower quality if still large (e.g. tall screenshots)
    if (outSize > IMAGE_SECOND_PASS_THRESHOLD) {
      try {
        const secondPath = await compressImageAsync({ src: outPath, quality: 55 })
        const secondSize = await getFileSizeAsync(secondPath)
        if (!secondSize || secondSize < outSize) {
          outPath = secondPath
          outSize = secondSize || outSize
        }
      } catch {
        // Keep first-pass result
      }
    }
    // Only use compressed version if it is actually smaller (or original size was unknown)
    if (size > 0 && outSize > 0 && outSize >= size && !needsResize) {
      return { path: filePath, size }
    }
    return { path: outPath, size: outSize || size }
  } catch (err) {
    console.warn('[chat] compressImage failed, using original', err)
    return { path: filePath, size }
  }
}

function detectImageType(filePath) {
  const m = String(filePath || '').match(/\.([a-zA-Z0-9]+)(?:\?|$)/)
  const ext = m ? m[1].toLowerCase() : 'jpg'
  if (ext === 'png') return { ext: 'png', mimeType: 'image/png' }
  if (ext === 'webp') return { ext: 'webp', mimeType: 'image/webp' }
  if (ext === 'gif') return { ext: 'gif', mimeType: 'image/gif' }
  return { ext: 'jpg', mimeType: 'image/jpeg' }
}

// A file picked from a chat is sent as a file, images included — the 图片
// picker is the way to send a picture as a picture.
const FILE_MIMES = {
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv',
  json: 'application/json', xml: 'application/xml', html: 'text/html',
  zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar',
  '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  mp3: 'audio/mpeg', mp4: 'video/mp4', mov: 'video/quicktime',
}

/** wx.chooseMessageFile's entry, with what the chip and the upload need. */
function describeFile(f) {
  const name = String(f.name || 'file')
  const size = f.size || 0
  const ext = extOf(name)
  return {
    path: f.path,
    name,
    size,
    mimeType: FILE_MIMES[ext] || 'application/octet-stream',
    ext: ext ? ext.toUpperCase() : 'FILE',
    sizeText: formatSize(size),
  }
}

// ── Page ──

Page({
  // Phone-tool confirm modal (shared with index/settings; app.js does the dispatching)
  ...phoneActions.pageHandlers,

  data: {
    sessionId: '',
    messages: [],
    inputText: '',
    // Agent identity (URL param is a display fallback; session detail is
    // authoritative once loaded) + capability gating. Defaults = claude/all-on,
    // identical to pre-provider behavior.
    provider: 'claude',
    providerLabel: 'Claude',
    caps: { ...DEFAULT_CAPS },
    thinking: false,
    sending: false,
    scrollToId: '',
    scrollAnimated: true,
    anchorScrollTop: 0, // only written when compensating a history prepend
    lastAgentId: '', // live agent message id (streaming display)
    aborting: false,
    uploading: false,
    selectedImages: [], // [{ path, base64, size }]
    selectedFiles: [], // [{ path, name, size, mimeType, ext, sizeText }]
    uploadNote: '', // "正在发送 x.pdf · 40%" while a file is on its way
    remoteControlled: false,
    linkDown: '', // status line while the relay/hub link is unusable ('' = fine)
    yoloMode: false,
    queuedCount: 0,
    // How the next message is taken while the agent answers (SEND_MODES),
    // for a session with sendNow — the chip beside the input
    sendMode: 'queue',
    sendModeLabel: '排队',
    wallpaperClass: '',
    skinClass: 'muse',     // 'muse' | 'muse night' | ''
    isMuseSkin: true,      // 缪斯外观开（玩偶头部等）
    wallpaperCustomPath: '',
    cardMode: false,
    phoneModal: { visible: false, actionId: '', tool: '', params: {} },
    showShortcutPopup: false,
    showActionMenu: false,
    shortcutList: [],
    editingShortcut: null,
    editingIndex: -1,
    compacting: false,
    compactProgress: 0,
    // ── 自定义导航 + 缪斯玩偶头部 ──
    statusBarHeight: 20,
    navBarHeight: 44,
    navTotalHeight: 64,   // statusBar + navBar，给 fixed 状态条当 top
    statusTop: 64,        // 状态条出现时消息区的 padding-top
    sessionTitle: '对话',
    sessionModel: '',
    sessionDir: '',
    personaName: '',
    headerName: 'Claude', // 玩偶下的名字：角色名 > agent 名
    mascotState: 'idle',
    showJumpBottom: false,  // idle | thinking | off
    mascotPanelOpen: false,
    statusText: '已连接',
    visibleTimeIdx: -1,
    shareImagePath: '',
    selecting: false,
    selectedIds: [],
    loadingMore: false,
  },

  _isNearBottom: true,
  _viewportHeight: 0,
  _userDragging: false, // true between binddragstart / binddragend (user touch only)
  _lastScrollTop: 0,
  _lastMsgHash: '',
  _aborted: false,
  _hasMoreMessages: false,
  _nextBeforeSeq: null,
  _loadingMore: false,
  _lastSeq: 0,
  _detailTimer: null,
  _saveCacheTimer: null,

  _msgEqual(a, b) {
    if (a === b) return true
    if (!a || !b) return false
    if (a.id !== b.id || a.role !== b.role || a._hidden !== b._hidden) return false
    if (a.text !== b.text || a.hasProcess !== b.hasProcess || a.procCount !== b.procCount || a.processOpen !== b.processOpen) return false
    //「排队中」on the bubble goes when the server picks the message up
    if (!!a.queued !== !!b.queued) return false
    if (a.queueItemId !== b.queueItemId) return false
    const al = a.liveItems || [], bl = b.liveItems || []
    if (al.length !== bl.length) return false
    for (let i = 0; i < al.length; i++) {
      if (al[i].kind !== bl[i].kind || al[i].state !== bl[i].state || al[i].name !== bl[i].name ||
          al[i].summary !== bl[i].summary || al[i].text !== bl[i].text) return false
    }
    const aa = a.attachments || [], ba = b.attachments || []
    if (aa.length !== ba.length) return false
    for (let i = 0; i < aa.length; i++) {
      if ((aa[i] && aa[i].previewUrl) !== (ba[i] && ba[i].previewUrl)) return false
    }
    const ab = a.blocks || [], bb = b.blocks || []
    if (ab.length !== bb.length) return false
    for (let i = 0; i < ab.length; i++) {
      const x = ab[i], y = bb[i]
      // Identity first: a permission card rebuilt for ANOTHER request is a
      // change even when every rendered flag matches. Without this the pending
      // card kept showing an already-resolved request and 允许 sent its stale
      // requestId. (Scoped to permission cards: a tool-call block falls back to
      // a random id when the hub sends none, and comparing that would re-write
      // the message — and reset its expanded state — on every refresh.)
      if (x.name !== y.name || x.isError !== y.isError) return false
      if (x.type === 'permission' &&
          (x.requestId !== y.requestId || x.toolId !== y.toolId || x.tool !== y.tool ||
           JSON.stringify(x.questions) !== JSON.stringify(y.questions))) return false
      if (x.type !== y.type || x.state !== y.state || x.text !== y.text ||
          x.expanded !== y.expanded || x._isProc !== y._isProc ||
          x._isInterText !== y._isInterText ||
          x._isLatestThinking !== y._isLatestThinking ||
          x.resultDisplay !== y.resultDisplay || x.hidden !== y.hidden) return false
      // The file a card names once it has its result (预览, and the file card
      // under the reply): a card that completed live has none until a reload
      // brings them — that reload must reach the screen
      if (x.hasPreviewableFile !== y.hasPreviewableFile || x.previewFilePath !== y.previewFilePath) return false
      if (x.type === 'tool-group') {
        const xt = x.tools || [], yt = y.tools || []
        if (xt.length !== yt.length) return false
        for (let j = 0; j < xt.length; j++) {
          if (xt[j].toolId !== yt[j].toolId || xt[j].state !== yt[j].state ||
              xt[j].expanded !== yt[j].expanded || xt[j]._showLive !== yt[j]._showLive ||
              xt[j].resultDisplay !== yt[j].resultDisplay || xt[j].isError !== yt[j].isError ||
              xt[j].hasPreviewableFile !== yt[j].hasPreviewableFile || xt[j].previewFilePath !== yt[j].previewFilePath) return false
        }
      }
    }
    return true
  },

  /**
   * Commit a new messages array using minimal path-level setData when the
   * prefix is stable (avoids re-serializing 50 historical messages on every update).
   */
  _commitMessages(nextMessages, extraData = {}) {
    const prev = this.data.messages || []
    const next = nextMessages || []
    let canPatch = next.length >= prev.length
    if (canPatch) {
      for (let i = 0; i < prev.length; i++) {
        if (!prev[i] || !next[i] || prev[i].id !== next[i].id) {
          canPatch = false
          break
        }
      }
    }
    if (!canPatch) {
      this.setData({ messages: next, ...extraData }, () => this._measureViewport())
      return
    }
    const patch = { ...extraData }
    let hasMsgPatch = false
    for (let i = 0; i < next.length; i++) {
      if (i >= prev.length || !this._msgEqual(prev[i], next[i])) {
        patch[`messages[${i}]`] = next[i]
        hasMsgPatch = true
      }
    }
    if (hasMsgPatch || Object.keys(extraData).length > 0) {
      this.setData(patch, () => this._measureViewport())
    }
  },

  // A picture that only exists on the computer arrives as a file chip: pull it
  // in (utils/remote-images, one at a time) and swap the chip for the picture
  _fetchRemoteImages(list) {
    const sessionId = this.data.sessionId
    require('../../utils/remote-images').fetch(list, sessionId, (attPath, localPath) => {
      // The page may have moved to another chat while the picture was loading
      if (this.data.sessionId !== sessionId) return
      const patch = {}
      const messages = this.data.messages || []
      messages.forEach((m, mi) => {
        const atts = (m && m.attachments) || []
        atts.forEach((att, ai) => {
          if (!att || att.path !== attPath || att.previewUrl) return
          att.previewUrl = localPath
          att.isImage = true
          patch[`messages[${mi}].attachments[${ai}]`] = att
        })
      })
      if (Object.keys(patch).length) this.setData(patch)
    })
  },

  _messagesChanged(prev, next) {
    if (prev.length !== next.length) return true
    for (let i = next.length - 1; i >= 0; i--) {
      if (!this._msgEqual(prev[i], next[i])) return true
    }
    return false
  },

  onShareAppMessage() {
    const name = this._sessionName || 'CodePocket'
    const shareId = this._lastShareId
    const path = shareId ? `/pages/share-preview/share-preview?shareId=${shareId}` : '/pages/index/index'
    console.log('[chat] onShareAppMessage, _lastShareId:', shareId, 'path:', path)
    return {
      title: `${name} — CodePocket`,
      path,
      imageUrl: this.data.shareImagePath || '',
    }
  },

  onShareTimeline() {
    const shareId = this._lastShareId
    return {
      title: `${this._sessionName || 'CodePocket'} — CodePocket`,
      imageUrl: this.data.shareImagePath || '',
    }
  },

  onDragStart() {
    this._userDragging = true
  },

  onDragEnd() {
    this._userDragging = false
  },

  onScroll(e) {
    const { scrollTop, scrollHeight, deltaY } = e.detail
    this._lastScrollTop = scrollTop
    // The cached viewport goes stale: it is measured in onLoad/onShow before
    // the wallpaper's inline padding-top and the input bar settle (98px off
    // on device). A stale-but-smaller height fails the at-bottom check by
    // exactly that much — 「一键到底」lit on a page already at its end.
    // Whenever the end is within reach but not "reached", trust a fresh
    // measurement over the cache (one query per such event, not per frame).
    let viewportHeight = this._viewportHeight
    if (viewportHeight && scrollHeight - (scrollTop + viewportHeight) < 160 && !(scrollTop + viewportHeight >= scrollHeight - 60)) {
      this._measureViewport()
      viewportHeight = this._viewportHeight
    }
    const atBottom = !!viewportHeight && scrollTop + viewportHeight >= scrollHeight - 60
    this._lastScroll = { scrollTop, scrollHeight, atBottom, deltaY }   // __probe reads it

    // Unpin on ANY upward movement, however slow. bindscroll fires per
    // frame during a drag, so a single event's deltaY is small — the old
    // `deltaY < -50` unpin only caught fast flicks, and slow reading
    // scrolls kept auto-follow enabled, so every reload during streaming
    // yanked the view back down.
    //  - finger-down drag (deltaY < 0 while _userDragging) → slow scrolls,
    //    even inside the bottom epsilon
    //  - deltaY < -50 → fast flicks + momentum after the finger lifts —
    //    but only from a position that is not the bottom: content growing
    //    under a parked viewport also reports a large negative deltaY, and
    //    that is not a gesture (it unpinned the pill on a page at its end)
    const draggingUp = this._userDragging && deltaY !== undefined && deltaY < 0
    const flickUp = deltaY !== undefined && deltaY < -50 && !atBottom

    // Outside those gestures, geometry is authoritative (covers any scroll
    // speed and environments where deltaY is undefined) — EXCEPT while our
    // own scrollToBottom animation passes through non-bottom positions.
    const animating = Date.now() < (this._programmaticScrollUntil || 0)

    if (draggingUp || flickUp) {
      this._isNearBottom = false
    } else if (!animating) {
      this._isNearBottom = atBottom
    }
    // 离开底部时浮出「一键到底」胶囊（Muse 同款）
    const showJump = !this._isNearBottom && !!viewportHeight
    if (showJump !== this.data.showJumpBottom) this.setData({ showJumpBottom: showJump })

    // Clear stale scrollToId so setData doesn't re-trigger it
    if (this.data.scrollToId && !this._isNearBottom) {
      this.setData({ scrollToId: '' })
    }
  },

  _applySkin() {
    const theme = require('../../utils/theme')
    const wp = theme.readWallpaper()
    const skin = theme.skinClass(wp)
    const patch = {}
    if (skin !== this.data.skinClass) { patch.skinClass = skin; patch.isMuseSkin = skin !== '' }
    if (wp.type === 'preset') { const c = theme.wallpaperClass(wp); if (c !== this.data.wallpaperClass) patch.wallpaperClass = c }
    else if (wp.type === 'custom' && wp.path !== this.data.wallpaperCustomPath) patch.wallpaperCustomPath = wp.path
    if (Object.keys(patch).length) this.setData(patch)
    theme.applyNavBar()
  },

  // 自动化自测用：把一组原始消息解析后塞进当前列表（只 setData，不写缓存、不触发保存）
  _injectTestMessages(raw) {
    this._injecting = true
    this._hasMoreMessages = false
    this._nextBeforeSeq = null
    const parsed = raw.map((m) => parser.parseMessage(m)).filter(Boolean)
    // 模拟线上「tool_result 回填」：把带 _result 的 tool_use 标成完成态并展开
    for (const m of parsed) {
      for (const b of (m.blocks || [])) {
        if (b.type !== 'tool-call') continue
        const r = raw.find((x) => x._forTool === b.toolId)
        if (!r) continue
        b.state = 'completed'
        b.resultDisplay = r._resultText
        b.isError = !!r._isError
        b.expanded = true
        b.resultExpanded = true
      }
    }
    this.setData({ messages: parsed, lastAgentId: '' })
  },

  // 自动化自测用（/tmp 脚本通过 automator 调），无副作用
  _probeTheme() {
    const theme = require('../../utils/theme')
    return { cardStyle: theme.readCardStyle(), muse: theme.readMuse(), night: theme.isNight(), wp: theme.readWallpaper() }
  },

  onLoad(options) {
    const sessionId = options.sessionId || ''
    this._sessionName = decodeURIComponent(options.name || '对话')
    // Provider fallback from URL (spawn/resume navigation); overwritten by
    // the authoritative session detail on first loadMessages()
    const urlProvider = PROVIDERS[options.provider]
    this.setData({
      sessionId,
      sessionTitle: this._sessionName,
      ...(urlProvider ? { provider: urlProvider.key, providerLabel: urlProvider.label } : {}),
    })
    // 自定义导航：量出状态栏 + 导航栏高度（胶囊位置推算），导航栏区域用页面自绘
    try {
      const win = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync()
      const statusBarHeight = win.statusBarHeight || 20
      const menu = wx.getMenuButtonBoundingClientRect()
      const navBarHeight = (menu.top - statusBarHeight) * 2 + menu.height
      this._navBase = statusBarHeight + navBarHeight
      this._museHeaderExtra = 38 // 玩偶头部比普通导航多出的高度（px，与 wxml 内联高度一致）
      this.setData({
        statusBarHeight,
        navBarHeight,
        navTotalHeight: this._navBase,
        statusTop: this._navBase + 28,
      })
    } catch {}
    wx.setNavigationBarTitle({ title: this._sessionName })

    // Load wallpaper（缺省缪斯）
    const theme = require('../../utils/theme')
    const wp = theme.readWallpaper()
    if (wp.type === 'preset') this.setData({ wallpaperClass: theme.wallpaperClass(wp) })
    else if (wp.type === 'custom') this.setData({ wallpaperCustomPath: wp.path })
    this._applySkin()
    // 缪斯头部更高：fixed 状态条要下移到玩偶头部之下
    if (this.data.skinClass !== '' && this._museHeaderExtra) {
      const base = this._navBase + this._museHeaderExtra
      this.setData({ navTotalHeight: base, statusTop: base + 28 })
    }

    // Load card mode
    this.setData({ cardMode: theme.readCardStyle() })

    const relay = require('../../utils/relay')
    // autoConnect answers "cannot connect" when there is no key to pair with —
    // never set up, or revoked (relay.js wipes it after invalid_key): only the
    // setup page can issue a new one
    if (!relay.autoConnect((msg) => this.onWsEvent(msg))) {
      wx.redirectTo({ url: '/pages/setup/setup' })
      return
    }
    // Clean up expired (>7 days) local cached images in background
    imageCache.cleanupExpiredImages()

    // Restore from cache first, then refresh in background
    this._restoreCache()
    this._skipFirstShowLoad = true
    this.loadMessages()

    // Measure scroll viewport height for near-bottom detection
    this._measureViewport()
  },

  onShow() {
    // A drag that ended off-page (incoming call, home swipe) never fires
    // dragend — clear the flag so a stale "dragging" state can't unpin.
    this._userDragging = false
    // 从设置页换了壁纸/外观回来：根节点与壁纸层跟着换（含状态栏颜色）
    this._applySkin()
    const relay = require('../../utils/relay')
    // Restore YOLO mode state
    const savedYolo = wx.getStorageSync(`yolo_${this.data.sessionId}`)
    if (savedYolo) this.setData({ yoloMode: true })

    // Restore unsent input text
    const savedInput = wx.getStorageSync(`draft_${this.data.sessionId}`)
    if (savedInput && !this.data.inputText) this.setData({ inputText: savedInput })

    // Prefill from toolbox guide
    const app = getApp()
    if (app.chatPrefill) {
      this.setData({ inputText: app.chatPrefill })
      delete app.chatPrefill
    }
    if (app.chatImage) {
      const path = app.chatImage
      delete app.chatImage
      compressImageIfNeeded(path, 0)
        .then((compressed) => readFileAsBase64(compressed.path).then((base64) => ({ compressed, base64 })))
        .then(({ compressed, base64 }) => {
          const cur = this.data.selectedImages || []
          if (cur.length >= 9) return
          this.setData({
            selectedImages: [...cur, { path: compressed.path, base64, size: compressed.size || 0 }],
          })
        })
        .catch(() => {})
    }

    relay.ensureAlive((msg) => this.onWsEvent(msg))
    // Re-measure viewport — keyboard show/hide during previous session
    // invalidates the cached height and misfires near-bottom detection
    this._measureViewport()
    // Link verdict from the relay (paired / relay-only / off), now and on
    // every change — the mascot must not outlive a hub that went away
    relay.onStatus((state) => this._syncMascot(state))
    this._syncMascot()
    // WeChat invokes onShow immediately after onLoad — don't fire a duplicate
    // 50-message reload on page entry; only reload when returning from background/subpage.
    if (this._skipFirstShowLoad) {
      this._skipFirstShowLoad = false
    } else if (relay.isReady()) {
      this.loadMessages()
    }
  },

  onHide() {
    const relay = require('../../utils/relay')
    if (relay.linkState) relay.onStatus(null)
    const text = this.data.inputText
    const key = `draft_${this.data.sessionId}`
    if (text) wx.setStorageSync(key, text)
    else wx.removeStorageSync(key)
  },

  onUnload() {
    const text = this.data.inputText
    const key = `draft_${this.data.sessionId}`
    if (text) wx.setStorageSync(key, text)
    else wx.removeStorageSync(key)
    if (this._reloadTimer) { clearTimeout(this._reloadTimer); this._reloadTimer = null }
    if (this._detailTimer) { clearTimeout(this._detailTimer); this._detailTimer = null }
    if (this._saveCacheTimer) { clearTimeout(this._saveCacheTimer); this._saveCacheTimer = null }
    if (this._yoloTimer) { clearTimeout(this._yoloTimer); this._yoloTimer = null }
  },

  /**
   * Load all messages from the hub API, parse into structured blocks,
   * and pair tool_results with their tool-calls.
   */
  async loadMessages() {
    if (this._injecting) return   // 自测注入中，别被真数据覆盖
    // Skip-if-busy: when the relay pipe is congested, a previous load may
    // still be in-flight (getMessages + getSessionDetail REST round-trips).
    // Piling another request on top just makes congestion worse and triggers
    // 60s Request timeouts. Instead mark needs-reload and re-run once on
    // completion.
    if (this._loadingMessages) {
      this._needsReload = true
      return
    }
    this._loadingMessages = true
    this._lastReloadAt = Date.now()
    const relay = require('../../utils/relay')
    try {
      const [data, detailResult] = await Promise.all([
        relay.getMessages(this.data.sessionId),
        relay.getSessionDetail(this.data.sessionId).catch(() => null),
      ])
      // Empty/undecryptable response — keep current view, don't wipe messages
      if (!data || !Array.isArray(data.messages)) return
      const raw = data.messages
      if (this.data.linkDown) this.setData({ linkDown: '' })
      this._syncMascot()
      this._hasMoreMessages = !!data.page?.hasMore
      this._nextBeforeSeq = data.page?.nextBeforeSeq || null
      // Track highest seq for 0-RTT SSE gap detection
      let maxSeq = this._lastSeq || 0
      for (const m of raw) {
        if (typeof m.seq === 'number' && m.seq > maxSeq) maxSeq = m.seq
      }
      this._lastSeq = maxSeq
      // Reset tool-call tracking before batch parse
      parser.reset()

      // Parse all messages in order (oldest first)
      const messages = raw.map(m => parser.parseMessage(m)).filter(Boolean)

      // Merge consecutive tool-call-only messages into tool-groups,
      // preserving expanded state from current rendered messages
      const prevState = parser.captureExpandState(this.data.messages)
      const merged = parser.mergeToolCallMessages(messages, prevState)
      imageCache.enrichMessagesWithLocalImages(merged)
      this._fetchRemoteImages(merged)

      // Detect queued messages (user messages with invokedAt === null)
      let queuedCount = 0
      for (const m of raw) {
        const unwrapped = unwrapEnvelope(m)
        if (unwrapped && unwrapped.role === 'user' && m.invokedAt === null && m.status !== 'failed') {
          queuedCount++
        }
      }

      // Protect just-sent user messages from being wiped by a reload that
      // races ahead of the server persisting them (zcode writes async).
      // If the current list ends with a local user message that the server
      // response doesn't yet contain, keep it appended — but only until the
      // server has it, and never for long: re-appending unconditionally left
      // a duplicate bubble after the reply whenever one reload landed after
      // the agent had already answered.
      if (this.data.messages.length > 0) {
        const prev = this.data.messages
        const lastMsg = prev[prev.length - 1]
        if (lastMsg && lastMsg.role === 'user' && String(lastMsg.id || '').startsWith('local_') &&
            Date.now() - (lastMsg._sentAt || 0) <= LOCAL_BUBBLE_TTL &&
            !serverHasSend(prev, merged, raw, lastMsg)) {
          merged.push(lastMsg)
        }
      }

      // After the two steps above: which message is "live" is decided from
      // how the list ends (see _applyProcessFlags)
      this._applyProcessFlags(merged, queuedCount)

      // Fetch pending permissions + remote state from session detail
      let remoteControlled = false
      let sessionDetail = detailResult
      try {
        if (!sessionDetail) throw new Error('no detail')
        const agentState = sessionDetail.session?.agentState || {}
        const requests = agentState.requests || {}
        const pendingKeys = Object.keys(requests)
        remoteControlled = !!agentState.controlledByUser

        // Authoritative agent identity + capabilities (hub-reported; sessions
        // without these fields resolve to claude/all-on in providers.js)
        if (sessionDetail.session) {
          const provider = providerOf(sessionDetail.session)
          const caps = capsOf(sessionDetail.session)
          if (provider.key !== this.data.provider || provider.label !== this.data.providerLabel) {
            this.setData({ provider: provider.key, providerLabel: provider.label })
            this._syncHeaderName()
          }
          if (JSON.stringify(caps) !== JSON.stringify(this.data.caps)) {
            this.setData({ caps })
          }
          // 标题 / 模型 / 角色：以 hub 的会话元数据为准，进页面后跟随变化
          // （URL 里的 name 只是首屏兜底；Deva 要到首轮回复后才有标题）
          this._applySessionMeta(sessionDetail.session)
        }

        if (pendingKeys.length > 0) {
          // Auto-approve if YOLO mode is on — fire-and-forget, then fall
          // through: the messages fetched above must still be committed. (The
          // old awaited loop returned early, so nothing new reached the screen
          // for as long as a request stayed pending.)
          if (this.data.yoloMode) {
            this._yoloAutoApprove(pendingKeys)
          } else {
            const permBlocks = pendingKeys.map(reqId => {
              const req = requests[reqId]
              return {
                type: 'permission',
                requestId: reqId,
                tool: req.tool || '',
                input: typeof req.arguments === 'string' ? req.arguments : JSON.stringify(req.arguments || ''),
                // Hub normalizes vendor approval types → kind; unknown = generic
                kind: req.kind || '',
                kindLabel: kindLabel(req.kind),
                // Tool prompts carry no options; agents with their own question
                // cards (Deva's ask_user) send them so the card is answerable here
                questions: req.questions || [],
                selectedAnswers: {},
              }
            })
            merged.push({
              id: 'pending-perms',
              role: 'agent',
              timeStr: '',
              blocks: permBlocks,
            })
          }
        } else {
          this._yoloRetries = 0  // nothing pending: a later retry starts fast again
        }
      } catch {}

      // Skip update if messages haven't actually changed
      const prevLen = this.data.messages.length
      const newLen = merged.length
      const changed = newLen !== prevLen || (newLen > 0 && this._messagesChanged(this.data.messages, merged))

      // When server returns empty but we have cached messages (e.g. resumed session),
      // don't wipe them out — the new session hasn't synced messages yet
      if (newLen === 0 && prevLen > 0) {
        // Still update remoteControlled/queuedCount if changed
        if (remoteControlled !== this.data.remoteControlled || queuedCount !== this.data.queuedCount) {
          this.setData({ remoteControlled, queuedCount })
        }
      } else if (changed || remoteControlled !== this.data.remoteControlled || queuedCount !== this.data.queuedCount) {
        this._commitMessages(merged, { remoteControlled, queuedCount, lastAgentId: this._lastAgentId || '' })
        this._saveCache(merged)
      }
      if (this._isNearBottom) {
        // streaming correction — instant, no glide
        this.scrollToBottom(false)
      }

      // Detect if agent is still actively processing
      if (!this.data.aborting && !this._abortLatchBlocks(sessionDetail?.session?.thinking)) {
        // Prefer Hub's authoritative thinking state when available
        const hubThinking = sessionDetail?.session?.thinking
        let isActive = (hubThinking != null) ? !!hubThinking : undefined // undefined = unknown, fall back to heuristic

        if (isActive === undefined) {
          isActive = false
          // Last message is user with no agent response → agent is thinking
          const lastMsg = merged[merged.length - 1]
          if (lastMsg && lastMsg.role === 'user') {
            isActive = true
          }
          // Check for running tool calls
          if (!isActive) {
            for (const m of merged) {
              if (!m.blocks) continue
              for (const b of m.blocks) {
                if (b.type === 'tool-call' && b.state === 'running') { isActive = true; break }
              }
              if (isActive) break
            }
          }
        }

        if (isActive && !this.data.thinking) {
          this.setData({ thinking: true })
          this._syncMascot()
        } else if (!isActive && this.data.thinking) {
          this.setData({ thinking: false })
          this._syncMascot()
          // Turn finished. Process blocks hide themselves via the render
          // condition (!_isProc || processOpen): everything but the reply —
          // tools, thinking, and the earlier narration paragraphs (see
          // _applyProcessFlags: only the newest narration stays inline, and
          // once the reply lands even that folds behind 「中间过程」). A toggle
          // the user opened on purpose stays open.
        }
      }
    } catch (e) {
      console.error('[chat] loadMessages failed', e)
      // Say why nothing is arriving instead of failing silently
      const m = (e && e.message) || ''
      if (relay.isRateLimited()) this.setData({ linkDown: '操作过于频繁，稍后自动重试' })
      else if (m.indexOf('Hub offline') >= 0) this.setData({ linkDown: '终端未连接' })
      else if (m === 'Request timeout') this.setData({ linkDown: '连接超时' })
      else if (e && e.status === 503) this.setData({ linkDown: '未连接到服务' })
      this._syncMascot()
    } finally {
      this._loadingMessages = false
      if (this._needsReload) {
        this._needsReload = false
        setTimeout(() => this.loadMessages(), 100)
      }
    }
  },

  // Measure a node's viewport-space top (for scroll anchoring). Returns
  // null when the node can't be measured.
  _measureRectTop(selector) {
    return new Promise((resolve) => {
      wx.createSelectorQuery()
        .select(selector)
        .boundingClientRect((rect) => resolve(rect ? rect.top : null))
        .exec()
    })
  },

  // First non-hidden message index at/after `from` (hidden messages have
  // no DOM node, so their #msg-N anchors don't exist).
  _firstVisibleIdx(list, from) {
    for (let i = Math.max(0, from); i < list.length; i++) {
      if (!list[i] || !list[i]._hidden) return i
    }
    return -1
  },

  async loadMoreMessages() {
    if (this._loadingMore || this._loadingMessages || !this._hasMoreMessages || !this._nextBeforeSeq) return
    if (Date.now() - (this._lastReloadAt || 0) < 2500) return
    if (this._injecting) return   // 自测注入中，不拉历史
    this._loadingMore = true
    this.setData({ loadingMore: true })

    const relay = require('../../utils/relay')
    try {
      // Scroll anchoring: remember where the current first message sits.
      // After prepending history, the same scrollTop would show completely
      // different (later) content — felt like the page scrolling itself.
      const hasCurrent = this.data.messages.length > 0
      const prevVisibleIdx = hasCurrent ? this._firstVisibleIdx(this.data.messages, 0) : -1
      const prevFirstTop = prevVisibleIdx >= 0 ? await this._measureRectTop(`#msg-${prevVisibleIdx}`) : null

      const data = await relay.getMessages(this.data.sessionId, { beforeSeq: this._nextBeforeSeq })
      const raw = data.messages || []
      if (raw.length === 0) {
        this._hasMoreMessages = false
        this.setData({ loadingMore: false })
        this._loadingMore = false
        return
      }

      this._hasMoreMessages = !!data.page?.hasMore
      this._nextBeforeSeq = data.page?.nextBeforeSeq || null

      parser.reset()
      const olderMessages = raw.map(m => parser.parseMessage(m)).filter(Boolean)

      // Merge with existing messages: older ones first, then current
      const allRaw = olderMessages
      const prevState = parser.captureExpandState(this.data.messages)
      const merged = parser.mergeToolCallMessages(allRaw, prevState)
      imageCache.enrichMessagesWithLocalImages(merged)
      this._fetchRemoteImages(merged)

      // Append current messages (re-parsed with fresh parser state)
      const currentParsed = this.data.messages.map(m => ({ ...m }))
      const finalMessages = [...merged, ...currentParsed]
      const prependedCount = merged.length
      this._applyProcessFlags(finalMessages)

      this.setData({ messages: finalMessages, loadingMore: false, lastAgentId: this._lastAgentId || '' }, async () => {
        // The old first message now sits prependedCount slots down. Put the
        // viewport back on the same content: target scrollTop = rect delta
        // + current scrollTop (the rect delta alone is only valid if the
        // user didn't scroll while the fetch was in flight).
        if (prevFirstTop === null) return
        const newVisibleIdx = this._firstVisibleIdx(finalMessages, prevVisibleIdx + prependedCount)
        if (newVisibleIdx < 0) return
        const newFirstTop = await this._measureRectTop(`#msg-${newVisibleIdx}`)
        if (newFirstTop === null) return
        const shift = newFirstTop - prevFirstTop
        if (Math.abs(shift) > 2) {
          this.setData({ anchorScrollTop: (this._lastScrollTop || 0) + shift })
        }
      })
    } catch (e) {
      console.error('[chat] loadMoreMessages failed', e)
      this.setData({ loadingMore: false })
    }
    this._loadingMore = false
  },

  // ── Message cache ──

  _cacheKey() {
    return `msg_cache_${this.data.sessionId}`
  },

  _restoreCache() {
    try {
      const cached = wx.getStorageSync(this._cacheKey())
      if (cached && cached.messages && cached.messages.length > 0) {
        this._hasMoreMessages = cached.hasMore || false
        this._nextBeforeSeq = cached.nextBeforeSeq || null
        imageCache.enrichMessagesWithLocalImages(cached.messages)
        this._fetchRemoteImages(cached.messages)
        this._applyProcessFlags(cached.messages)
        // Scroll once the cached list is actually rendered (setData callback),
        // not on a blind timer that can fire against a half-laid-out list
        this.setData({ messages: cached.messages, lastAgentId: this._lastAgentId || '' }, () => {
          this.scrollToBottom()
        })
      }
    } catch {}
  },

  _saveCache(messages) {
    try {
      wx.setStorage({
        key: this._cacheKey(),
        data: {
          messages,
          hasMore: this._hasMoreMessages,
          nextBeforeSeq: this._nextBeforeSeq,
          savedAt: Date.now(),
        },
      })
    } catch {}
  },

  _scheduleSaveCache() {
    if (this._saveCacheTimer) clearTimeout(this._saveCacheTimer)
    this._saveCacheTimer = setTimeout(() => {
      this._saveCacheTimer = null
      this._saveCache(this.data.messages || [])
    }, 500)
  },

  // ── WebSocket events (0-RTT direct SSE consumption + lightweight session detail) ──

  _scheduleReload(delayMs = 300) {
    if (this._reloadTimer) clearTimeout(this._reloadTimer)
    this._reloadTimer = setTimeout(() => {
      this._reloadTimer = null
      this.loadMessages()
    }, delayMs)
  },

  // Lightweight GET /sessions/:id (~1KB) for pending permissions & remote state
  // without re-downloading 50 messages.
  _scheduleSessionDetailRefresh(delayMs = 250) {
    if (this._detailTimer) clearTimeout(this._detailTimer)
    this._detailTimer = setTimeout(() => {
      this._detailTimer = null
      this._refreshSessionDetail()
    }, delayMs)
  },

  // YOLO: approve every pending request — fire-and-forget, at most one approve
  // in flight per request — and look again later with backoff. The old loop
  // awaited each approve and re-polled every 400–500ms with no cap (~250
  // requests/min for as long as an approval kept failing).
  _yoloAutoApprove(pendingKeys) {
    const relay = require('../../utils/relay')
    if (!this._yoloInflight) this._yoloInflight = new Set()
    for (const reqId of pendingKeys) {
      if (this._yoloInflight.has(reqId)) continue
      this._yoloInflight.add(reqId)
      relay.approvePermission(this.data.sessionId, reqId)
        .catch(() => {})
        .then(() => this._yoloInflight.delete(reqId))
    }
    // Consecutive retries back off (0.5s → 8s) and stop once nothing is pending
    this._yoloRetries = Math.min((this._yoloRetries || 0) + 1, 5)
    const delay = Math.min(500 * Math.pow(2, this._yoloRetries - 1), 8000)
    if (this._yoloTimer) clearTimeout(this._yoloTimer)
    this._yoloTimer = setTimeout(() => {
      this._yoloTimer = null
      this._refreshSessionDetail()
    }, delay)
  },

  // The _aborted latch (set by onAbort) hides the zombie "still thinking"
  // updates of the turn that was just aborted. It lifts as soon as the hub
  // says that turn is over, so the NEXT turn — started here, from the
  // terminal, or from the queue — shows its spinner and abort button again.
  // (It used to hold until this page itself sent a message.) Returns true
  // while thinking updates must still be ignored.
  _abortLatchBlocks(hubThinking) {
    if (!this._aborted) return false
    if (hubThinking === false) this._aborted = false
    return this._aborted
  },

  /** 会话元数据 → 标题 / 模型 / 角色（hub 为准，URL name 只是首屏兜底） */
  _applySessionMeta(sess) {
    const meta = (sess && sess.metadata) || {}
    const patch = {}
    const name = typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : ''
    if (name && name !== this.data.sessionTitle) {
      patch.sessionTitle = name
      this._sessionName = name
      wx.setNavigationBarTitle({ title: name })
    }
    const model = typeof meta.model === 'string' ? meta.model.trim() : ''
    if (model !== this.data.sessionModel) patch.sessionModel = model
    // 工作目录：hub 给的是绝对路径；没有就不显示这一行
    const dir = typeof meta.path === 'string' ? meta.path.trim() : ''
    if (dir !== this.data.sessionDir) patch.sessionDir = dir
    // persona id → 展示名（providers 缓存里有 personas 列表；拿不到就退回 id）
    const pid = typeof meta.persona === 'string' ? meta.persona : ''
    let pname = ''
    if (pid) {
      const list = getCachedProviders() || []
      const p = list.find(x => x.key === this.data.provider) || list.find(x => x.key === 'deva')
      const hit = p && Array.isArray(p.personas) ? p.personas.find(r => r.id === pid) : null
      pname = hit ? hit.name : pid
    }
    if (pname !== this.data.personaName) patch.personaName = pname
    if (Object.keys(patch).length) this.setData(patch)
    this._syncHeaderName()
  },

  /** 玩偶下显示谁在干活：角色名（小码酱）优先，否则 agent 名（Claude / Deva / ZCode / Codex） */
  _syncHeaderName() {
    const next = this.data.personaName || this.data.providerLabel || 'Claude'
    if (next !== this.data.headerName) this.setData({ headerName: next })
  },

  /** 玩偶三态：断开(linkDown) > 思考中(thinking) > 空闲；状态文案跟随 */
  _syncMascot(linkOverride) {
    const { thinking, mascotState } = this.data
    // The link verdict comes from the relay, not from "no error so far": the
    // mascot used to default to 「已连接」 and only an exception in loadMessages
    // could flip it, so a hub that went offline while the page sat open (or
    // before the first poll) kept a green 「已连接」 while settings said otherwise.
    const relay = require('../../utils/relay')
    const link = linkOverride || relay.linkState()
    const linkDown = this.data.linkDown
    let next, text
    if (link === 'off') { next = 'off'; text = linkDown || '未连接' }
    else if (link === 'relay') { next = 'off'; text = 'Hub 未连接' }
    else if (linkDown) { next = 'off'; text = linkDown }
    else if (thinking) { next = 'thinking'; text = '思考中…' }
    else { next = 'idle'; text = '已连接' }
    if (next === mascotState && text === this.data.statusText) return
    this.setData({ mascotState: next, statusText: text })
  },

  onTapMascot() { this.setData({ mascotPanelOpen: true }) },
  onCopyDir() {
    const d = this.data.sessionDir
    if (!d) return
    wx.setClipboardData({ data: d })
  },
  onCloseMascotPanel() { this.setData({ mascotPanelOpen: false }) },
  onMaskMove() {},
  noop() {},
  onToggleYolo() {
    const next = !this.data.yoloMode
    this.setData({ yoloMode: next })
    try { wx.setStorageSync(`yolo_${this.data.sessionId}`, next ? '1' : '') } catch {}
    if (next) this._refreshSessionDetail()
  },
  onPanelSessions() {
    this.setData({ mascotPanelOpen: false })
    wx.switchTab({ url: '/pages/index/index' })
  },
  onNavBack() {
    const pages = getCurrentPages()
    if (pages.length > 1) wx.navigateBack()
    else wx.switchTab({ url: '/pages/index/index' })
  },

  async _refreshSessionDetail() {
    const relay = require('../../utils/relay')
    try {
      const detail = await relay.getSessionDetail(this.data.sessionId)
      if (!detail || !detail.session) return
      const sess = detail.session
      const agentState = sess.agentState || {}
      const requests = agentState.requests || {}
      const pendingKeys = Object.keys(requests)
      const remoteControlled = !!agentState.controlledByUser

      // 标题/模型/角色跟随 hub（轮询路径）
      this._applySessionMeta(sess)

      // Auto-approve in YOLO mode
      if (pendingKeys.length > 0 && this.data.yoloMode) {
        this._yoloAutoApprove(pendingKeys)
        return
      }
      if (pendingKeys.length === 0) this._yoloRetries = 0  // nothing pending: a later retry starts fast again

      const list = (this.data.messages || []).filter((m) => m && m.id !== 'pending-perms')
      if (pendingKeys.length > 0) {
        const permBlocks = pendingKeys.map((reqId) => {
          const req = requests[reqId]
          return {
            type: 'permission',
            requestId: reqId,
            tool: req.tool || '',
            input: typeof req.arguments === 'string' ? req.arguments : JSON.stringify(req.arguments || ''),
            kind: req.kind || '',
            kindLabel: kindLabel(req.kind),
            questions: req.questions || [],
            selectedAnswers: {},
          }
        })
        list.push({ id: 'pending-perms', role: 'agent', timeStr: '', blocks: permBlocks })
      }

      const extra = {}
      if (remoteControlled !== this.data.remoteControlled) extra.remoteControlled = remoteControlled
      this._commitMessages(list, extra)

      if (!this.data.aborting && sess.thinking != null && !this._abortLatchBlocks(sess.thinking)) {
        const isActive = !!sess.thinking
        if (isActive && !this.data.thinking) {
          this.setData({ thinking: true })
          this._syncMascot()
        } else if (!isActive && this.data.thinking) {
          this.setData({ thinking: false })
          this._syncMascot()
          this._scheduleSaveCache()
        }
      }
      if (pendingKeys.length > 0 && this._isNearBottom) this.scrollToBottom(false)
    } catch {}
  },

  /**
   * Consume a Hub `message-received` SSE payload directly at 0-RTT (no GET round-trip)
   * and patch only the affected message index via path-level setData.
   */
  _applyIncomingMessage(rawMsg) {
    if (!rawMsg || !rawMsg.id) return

    // Sequence continuity check — Hub occasionally advances seq by 1-2 for internal
    // rows (e.g. ready events), so only treat larger jumps (>5) as a real missed-frame gap.
    if (typeof rawMsg.seq === 'number') {
      if (this._lastSeq && rawMsg.seq > this._lastSeq + 5) {
        this._scheduleReload(250)
      }
      if (!this._lastSeq || rawMsg.seq > this._lastSeq) {
        this._lastSeq = rawMsg.seq
      }
    }

    const cur = this.data.messages || []
    // Dedup if already present
    for (let i = cur.length - 1; i >= Math.max(0, cur.length - 15); i--) {
      if (cur[i] && cur[i].id === rawMsg.id) return
    }

    const parsed = parser.parseMessage(rawMsg)

    // Case 1: tool_result carrier (parseMessage returns null) — update matching tool block in place
    if (!parsed) {
      const unwrapped = unwrapEnvelope(rawMsg)
      const data = unwrapped && unwrapped.content && unwrapped.content.data
      const contentArr = data && data.type === 'user' && data.message && Array.isArray(data.message.content)
        ? data.message.content
        : null
      if (!contentArr) return
      const patch = {}
      let patched = false
      const noted = []   // { m, tool, prefix }: the cards that got their result here
      for (const blk of contentArr) {
        if (!isObject(blk) || blk.type !== 'tool_result' || !blk.tool_use_id) continue
        const targetId = blk.tool_use_id
        const resultDisplay = extractToolResultText(blk.content)
        const isError = !!blk.is_error
        // The card as a stored one is parsed (message-parser noteProducedFile):
        // with its result it may name a file — 预览 on the card, a file card
        // under the reply. Claude Code sends the result as a message of its own
        const note = (m, tool, prefix) => {
          tool.state = 'completed'
          tool.resultDisplay = resultDisplay
          tool.isError = isError
          noteProducedFile(tool)
          noted.push({ m, tool, prefix })
        }
        outer: for (let mi = cur.length - 1; mi >= 0; mi--) {
          const m = cur[mi]
          if (!m || !m.blocks) continue
          for (let bi = m.blocks.length - 1; bi >= 0; bi--) {
            const b = m.blocks[bi]
            if (b.type === 'permission' && b.toolId === targetId) {
              patch[`messages[${mi}].blocks[${bi}].hidden`] = true
              patched = true
              break outer
            }
            if (b.type === 'tool-call' && b.toolId === targetId) {
              patch[`messages[${mi}].blocks[${bi}].state`] = 'completed'
              patch[`messages[${mi}].blocks[${bi}].resultDisplay`] = resultDisplay
              patch[`messages[${mi}].blocks[${bi}].isError`] = isError
              patched = true
              note(m, b, `messages[${mi}].blocks[${bi}]`)
              if (Array.isArray(m.liveItems)) {
                m.liveItems.forEach((lv, li) => {
                  if (lv.toolId === targetId) patch[`messages[${mi}].liveItems[${li}].state`] = 'completed'
                })
              }
              break outer
            }
            if (b.type === 'tool-group' && Array.isArray(b.tools)) {
              for (let ti = b.tools.length - 1; ti >= 0; ti--) {
                if (b.tools[ti].toolId === targetId) {
                  patch[`messages[${mi}].blocks[${bi}].tools[${ti}].state`] = 'completed'
                  patch[`messages[${mi}].blocks[${bi}].tools[${ti}].resultDisplay`] = resultDisplay
                  patch[`messages[${mi}].blocks[${bi}].tools[${ti}].isError`] = isError
                  patched = true
                  note(m, b.tools[ti], `messages[${mi}].blocks[${bi}].tools[${ti}]`)
                  if (Array.isArray(m.liveItems)) {
                    m.liveItems.forEach((lv, li) => {
                      if (lv.toolId === targetId) patch[`messages[${mi}].liveItems[${li}].state`] = 'completed'
                    })
                  }
                  break outer
                }
              }
            }
          }
        }
      }
      if (patched) {
        for (const { tool, prefix } of noted) {
          for (const k of Object.keys(tool)) {
            if (k === 'hasPreviewableFile' || k.startsWith('preview')) patch[`${prefix}.${k}`] = tool[k]
          }
        }
        if (noted.some((n) => n.tool.hasPreviewableFile)) {
          // The file card under the reply is derived from those notes
          const filesBefore = cur.map((msg) => msg && JSON.stringify(msg.files))
          const shownBefore = noted.map((n) => n.tool._showLive)
          this._applyProcessFlags(cur)
          noted.forEach((n, i) => {
            if (n.tool._showLive !== shownBefore[i]) patch[`${n.prefix}._showLive`] = n.tool._showLive
          })
          cur.forEach((msg, mi) => {
            if (msg && JSON.stringify(msg.files) !== filesBefore[mi]) patch[`messages[${mi}].files`] = msg.files
          })
        }
        this.setData(patch)
        // A card that appeared under the reply grew the page below the
        // viewport; whoever was at the bottom stays at the bottom (the same
        // rule the user-echo path follows), so the view does not end up a
        // card's height short of the end with 「一键到底」lit
        if (this._isNearBottom) this.scrollToBottom(false)
        this._scheduleSaveCache()
      }
      return
    }

    // Case 2: user message echo — replace the optimistic local_* bubble (in
    // place, even when an agent message already landed after it) or append
    if (parsed.role === 'user') {
      imageCache.enrichMessagesWithLocalImages([parsed])
      this._fetchRemoteImages([parsed])
      const localIdx = findLocalBubble(cur, rawMsg, parsed)
      const local = localIdx >= 0 ? cur[localIdx] : null
      if (local) {
        if ((!parsed.attachments || parsed.attachments.length === 0) && local.attachments && local.attachments.length > 0) {
          parsed.attachments = local.attachments
        }
        this.setData({ [`messages[${localIdx}]`]: parsed })
      } else {
        // A turn started elsewhere (the terminal): the abort latch must not hide it
        this._aborted = false
        this.setData({ [`messages[${cur.length}]`]: parsed, lastAgentId: '' })
      }
      if (this._isNearBottom) this.scrollToBottom(false)
      this._scheduleSaveCache()
      return
    }

    // Case 3: agent message (text / thinking / tool-call / permission)
    const list = cur.map((m) => (m ? { ...m, blocks: m.blocks ? m.blocks.slice() : m.blocks } : m))
    let pendingPerms = null
    if (list.length > 0 && list[list.length - 1] && list[list.length - 1].id === 'pending-perms') {
      pendingPerms = list.pop()
    }

    // Merge consecutive tool-call-only messages in the same turn into a tool-group
    const isToolOnly = parsed.blocks && parsed.blocks.length > 0 && parsed.blocks.every((b) => b.type === 'tool-call')
    let mergedIntoPrev = false
    if (isToolOnly && list.length > 0) {
      const prev = list[list.length - 1]
      if (prev && prev.role === 'agent' && prev.blocks && prev.blocks.length > 0) {
        const lastBlk = prev.blocks[prev.blocks.length - 1]
        if (lastBlk.type === 'tool-group') {
          prev.blocks[prev.blocks.length - 1] = {
            ...lastBlk,
            tools: [...lastBlk.tools, ...parsed.blocks],
          }
          mergedIntoPrev = true
        } else if (lastBlk.type === 'tool-call') {
          prev.blocks[prev.blocks.length - 1] = {
            type: 'tool-group',
            tools: [lastBlk, ...parsed.blocks],
            expanded: false,
          }
          mergedIntoPrev = true
        }
      }
    }
    if (!mergedIntoPrev) {
      list.push(parsed)
    }

    this._applyProcessFlags(list)
    if (pendingPerms) list.push(pendingPerms)

    const extra = { lastAgentId: this._lastAgentId || '' }
    if (!this.data.aborting && !this._aborted && !this.data.thinking) {
      // Agent is actively emitting thinking or running tools — keep live process open
      const isLiveWork = parsed.blocks && parsed.blocks.some(
        (b) => b.type === 'thinking' || (b.type === 'tool-call' && b.state === 'running')
      )
      if (isLiveWork) {
        extra.thinking = true
      }
    }
    this._commitMessages(list, extra)
    if (this._isNearBottom) this.scrollToBottom(false)
    this._scheduleSaveCache()
  },

  onWsEvent(msg) {
    // Reconnected / paired — catch up anything missed while offline
    if (msg.type === 'paired') {
      if (this.data.linkDown) this.setData({ linkDown: '' })
      this._syncMascot()
      this.loadMessages()
      return
    }
    if (msg.type === 'pair-error') {
      // relay.js has already dealt with storage (invalid_key wipes key + tokens
      // and pauses pairing). Without this the page sat on an unpaired link and
      // the next send surfaced as a bogus "network interrupted" ~40s later.
      if (msg.code === 'invalid_key') {
        // Same recovery as the session list: setup re-registers a key. Say why
        // first — the redirect alone just dropped the user on the setup page.
        wx.showToast({ title: 'Key 已失效，请重新配对', icon: 'none', duration: 2500 })
        wx.redirectTo({ url: '/pages/setup/setup' })
      } else if (msg.code === 'rate_limited') {
        wx.showToast({ title: msg.error || '尝试过于频繁，请稍后重试', icon: 'none' })
      } else if (msg.code === 'hub_offline') {
        this.setData({ linkDown: '终端未连接' })
        this._syncMascot()
      }
      return
    }
    if (msg.type === 'hub-disconnected') {
      // The computer went offline (relay dropped the hub). Stop the live
      // indicators; the next `paired` frame reloads the real state.
      this.setData({ linkDown: '终端未连接', thinking: false })
      this._syncMascot()
      return
    }
    if (msg.type !== 'sse-event') return
    if (!msg.event) {
      this._scheduleReload(300)
      return
    }
    const evt = msg.event

    // Only react to events for the current session
    const sid = this.data.sessionId
    if (evt.sessionId && evt.sessionId !== sid) return

    if (evt.type === 'compact') {
      const p = evt.progress || evt.percent
      if (p !== undefined) {
        this.setData({ compacting: true, compactProgress: Math.round(p) })
      } else {
        this.setData({ compacting: true })
      }
      return
    }

    if (this.data.compacting) {
      this.setData({ compacting: false, compactProgress: 0 })
    }

    // 0-RTT direct push: Hub message-received carries the full message payload
    if (evt.type === 'message-received' && evt.message) {
      this._applyIncomingMessage(evt.message)
      return
    }

    // Session state update (thinking / permissions / non-hub agents)
    if (evt.type === 'session-updated') {
      const isExternalAgent = sid.startsWith('codex:') || sid.startsWith('zcode:')
      if (isExternalAgent || !evt.sessionId) {
        this._scheduleReload(300)
        return
      }
      let thinkingChanged = false
      if (evt.data && typeof evt.data.thinking === 'boolean' && !this.data.aborting && !this._abortLatchBlocks(evt.data.thinking)) {
        if (evt.data.thinking && !this.data.thinking) {
          thinkingChanged = true
          this.setData({ thinking: true })
          this._syncMascot()
          // The pending "处理中..." row is appended under the last message
          // and pushes the view off the bottom — follow it when pinned
          if (this._isNearBottom) this.scrollToBottom(false)
        } else if (!evt.data.thinking && this.data.thinking) {
          thinkingChanged = true
          this.setData({ thinking: false })
          this._syncMascot()
          this._scheduleSaveCache()
        }
      }
      // Hub emits a 10s activeAt heartbeat via session-updated while running.
      // Skip polling GET /sessions/:id on pure unchanged heartbeats; always refresh
      // when thinking flips or when evt.data is a non-heartbeat update (e.g. permissions).
      const isPureHeartbeat = !!(evt.data && evt.data.activeAt && typeof evt.data.thinking === 'boolean' && !thinkingChanged)
      if (!isPureHeartbeat) {
        this._scheduleSessionDetailRefresh(250)
      }
      return
    }

    // messages-consumed only means the runner dequeued a pending user message —
    // no new message was added, so just clear the queue badge instead of pulling 50 msgs.
    if (evt.type === 'messages-consumed') {
      // A queued message just started a new turn: the abort latch must not hide it
      this._aborted = false
      if (this.data.queuedCount > 0) this.setData({ queuedCount: 0 })
      return
    }

    if (evt.type === 'messages' || evt.type === 'message' || evt.type === 'messages-invalidated') {
      this._scheduleReload(250)
    }
  },

  // ── Input handling ──

  onInput(e) {
    this.setData({ inputText: e.detail.value })
  },

  /**
   * Send a text message with whatever is attached: images and files.
   */
  async onSend() {
    const text = this.data.inputText.trim()
    const selectedImages = this.data.selectedImages || [] // capture before clearing
    const selectedFiles = this.data.selectedFiles || []
    if ((!text && selectedImages.length === 0 && selectedFiles.length === 0) || this.data.sending) return

    // Checked before anything is cleared, so an oversized file can simply be removed
    const tooBig = selectedFiles.find((f) => f.size > MAX_FILE_BYTES)
    if (tooBig) {
      wx.showToast({ title: `「${tooBig.name}」超过 50 MB`, icon: 'none' })
      return
    }

    // How this one is taken while the agent is still answering: the chip's
    // pick, for this one message. Waiting its turn (the first of the choices)
    // is what an agent does with any message, so nothing is asked for then.
    const delivery = this.data.caps.sendNow && this.data.sendMode !== 'queue' ? this.data.sendMode : ''
    if (delivery === 'guide' && (selectedImages.length > 0 || selectedFiles.length > 0)) {
      // Steering goes with what the agent is doing; a file can only wait its turn
      wx.showToast({ title: '引导当前任务不能带图片或文件，请先切换发送方式', icon: 'none', duration: 2500 })
      return
    }

    const relay = require('../../utils/relay')
    const localMsgId = `local_${Date.now()}`
    // localId is echoed by the hub on the stored message — that is how a reload
    // recognizes this bubble as delivered (see serverHasSend)
    const localId = `wx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const userMsg = {
      id: localMsgId,
      localId,
      _sentAt: Date.now(),
      role: 'user',
      text,
      timeStr: formatTime(Date.now()),
      blocks: [{
        type: 'text',
        text,
        segments: [],
      }],
      attachments: normalizeAttachments([
        ...selectedImages.map((img) => ({ type: 'image', previewUrl: img.path })),
        ...selectedFiles.map((f) => ({ type: 'file', filename: f.name, mimeType: f.mimeType, size: f.size })),
      ]),
    }

    const nextIdx = (this.data.messages || []).length
    this.setData({
      sending: true,
      inputText: '',
      selectedImages: [],
      selectedFiles: [],
      showActionMenu: false,
      [`messages[${nextIdx}]`]: userMsg,
      thinking: true,
      aborting: false,
      lastAgentId: '', // new turn: don't live-expand the previous turn's process
    })
    this._aborted = false
    wx.removeStorageSync(`draft_${this.data.sessionId}`)
    this.scrollToBottom()

    // Build send text
    const sendText = text

    try {
      const attachments = []
      for (let i = 0; i < selectedImages.length; i++) {
        const img = selectedImages[i]
        const { ext, mimeType } = detectImageType(img.path)
        const filename = `image_${Date.now()}_${i}.${ext}`
        const uploadRes = await relay.uploadFile(this.data.sessionId, filename, img.base64, mimeType)
        const serverPath = uploadRes?.path || ''
        // Persist locally for 7 days so image stays visible across reloads
        await imageCache.saveLocalImage(img.path, [serverPath, filename])
        attachments.push({
          id: `att_${Date.now()}_${i}`,
          filename,
          mimeType,
          size: img.size || 0,
          path: serverPath,
        })
      }
      for (let i = 0; i < selectedFiles.length; i++) {
        const file = selectedFiles[i]
        const base64 = await readFileAsBase64(file.path)
        const uploadRes = await relay.uploadFile(this.data.sessionId, file.name, base64, file.mimeType, (done, total) => {
          this.setData({ uploadNote: `正在发送 ${file.name} · ${Math.round((done * 100) / total)}%` })
        })
        if (!uploadRes || !uploadRes.path) throw new Error(`「${file.name}」上传失败`)
        attachments.push({
          id: `att_${Date.now()}_${selectedImages.length + i}`,
          filename: file.name,
          mimeType: file.mimeType,
          size: file.size || 0,
          path: uploadRes.path,
        })
      }
      await relay.sendMessage(this.data.sessionId, sendText, attachments, localId, delivery)
      this.setData({ sending: false, uploadNote: '' })
      // The pick was for this one message; the next waits its turn again
      if (delivery) this._setSendMode('queue')
    } catch (err) {
      console.error('[chat] send failed', err)
      // Remove optimistic bubble so retrying won't duplicate it
      const cleaned = (this.data.messages || []).filter((m) => m && m.id !== localMsgId)
      this.setData({ sending: false, thinking: false, messages: cleaned, uploadNote: '' })
      this._syncMascot()
      this._offerResumeOrRetry(err, sendText, selectedImages, selectedFiles)
    }
  },

  /**
   * Send failed — figure out why and offer the right recovery path:
   *  - session inactive (terminal process exited, e.g. after 终止) → offer
   *    resume (继续对话) right here, carry over history + the unsent text;
   *    persistent-store agents (no process to restart) skip this
   *  - request timeout (zombie link, auto-reconnecting) → tell the user to retry
   *  - anything else → generic "start the conversation on the terminal" modal,
   *    or the real error + retry for persistent-store agents
   */
  async _offerResumeOrRetry(err, text, selectedImages, selectedFiles) {
    const relay = require('../../utils/relay')
    const timedOut = err && err.message === 'Request timeout'
    if (providerOf({ id: this.data.sessionId }).key === PROVIDERS.codex.key &&
        /already has an active writer/i.test(err && err.message || '')) {
      // Keep anything the user started typing during the failed request.
      this.setData({
        inputText: [text, this.data.inputText].filter(Boolean).join('\n'),
        selectedImages: [...(selectedImages || []), ...(this.data.selectedImages || [])],
        selectedFiles: [...(selectedFiles || []), ...(this.data.selectedFiles || [])],
      })
      wx.showModal({
        title: 'Codex 会话正在被占用',
        content: '请在电脑端关闭这条 Codex 对话，或退出正在使用它的终端 Codex。草稿已保留，释放会话后可重新发送。',
        showCancel: false,
        confirmText: '知道了',
      })
      return
    }
    let inactive = false
    let persistent = !!providerOf({ id: this.data.sessionId }).persistent
    // Store-backed sessions resume during send. Keep the original error even
    // when fetching session detail would also fail.
    if (!timedOut && !persistent) {
      try {
        const data = await relay.getSessionDetail(this.data.sessionId)
        const session = data && data.session
        inactive = !!(session && !session.active)
        persistent = !!providerOf(session).persistent
      } catch {}
    }
    if (inactive && !persistent) {
      wx.showModal({
        title: '对话已结束',
        content: '该对话的终端进程已退出，恢复后即可继续发送。',
        confirmText: '继续对话',
        cancelText: '关闭',
        success: async (res) => {
          if (!res.confirm) return
          wx.showToast({ title: '恢复中...', icon: 'loading', duration: 60000 })
          try {
            const result = await relay.resumeSession(this.data.sessionId)
            wx.hideToast()
            if (result && result.sessionId) {
              // Carry the history cache to the new session id so the
              // reopened chat shows the full conversation immediately.
              try {
                const old = wx.getStorageSync(`msg_cache_${this.data.sessionId}`)
                if (old && old.messages && old.messages.length > 0) {
                  wx.setStorageSync(`msg_cache_${result.sessionId}`, old)
                }
              } catch {}
              const app = getApp()
              if (text) app.chatPrefill = text  // prefill the unsent message
              wx.redirectTo({
                url: `/pages/chat/chat?sessionId=${result.sessionId}&name=${encodeURIComponent(this._sessionName || '对话')}`,
              })
            } else {
              wx.showToast({ title: '恢复中...', icon: 'none' })
            }
          } catch (e) {
            wx.hideToast()
            wx.showToast({ title: (e && e.message) || '恢复失败', icon: 'none' })
          }
        },
      })
      return
    }
    // Persistent-store agents retry in place with the real error on screen;
    // process-backed ones are pointed back to the list to restart the talk.
    const retry = timedOut || persistent
    wx.showModal({
      title: '发送失败',
      content: timedOut
        // A rate-limit pause looks like a dead link from here — say what it is
        ? (relay.isRateLimited() ? '连接被暂时限流，请过几分钟再试，期间会自动重试' : '网络连接中断，正在自动重连，请稍后重试')
        : persistent
          ? ((err && err.message) || '请重试')
          : '请确认终端已启动该对话（codepocket）',
      confirmText: retry ? '重试' : '启动对话',
      cancelText: '关闭',
      success: (res) => {
        if (!res.confirm) return
        if (retry) {
          // Restore the drafted text + attachments and send again
          this.setData({
            inputText: text,
            selectedImages: Array.isArray(selectedImages) ? selectedImages : [],
            selectedFiles: Array.isArray(selectedFiles) ? selectedFiles : [],
          })
          this.onSend()
        } else {
          wx.switchTab({ url: '/pages/index/index' })
        }
      },
    })
  },

  onToggleYolo() {
    if (!this.data.caps.permissionMode) return  // agent has no permission-mode API
    const newMode = !this.data.yoloMode
    this.setData({ yoloMode: newMode })
    wx.setStorageSync(`yolo_${this.data.sessionId}`, newMode ? '1' : '')
    const relay = require('../../utils/relay')
    relay.setPermissionMode(this.data.sessionId, newMode ? 'bypassPermissions' : 'default').catch(() => {})
    if (newMode) this.loadMessages() // trigger auto-approve for any pending
    wx.showToast({ title: newMode ? 'YOLO 模式已开启' : '已恢复默认模式', icon: 'none' })
  },

  // ── Tool-call interactions ──

  /**
   * Toggle expanded state on a tool-call block.
   * Dataset: msgIdx, blockIdx
   */
  onToggleTool(e) {
    const { msgIdx, blockIdx } = e.currentTarget.dataset
    const msgIdxNum = parseInt(msgIdx, 10)
    const blockIdxNum = parseInt(blockIdx, 10)
    const messages = this.data.messages
    const msg = messages[msgIdxNum]
    if (!msg || !msg.blocks || !msg.blocks[blockIdxNum]) return

    const key = `messages[${msgIdxNum}].blocks[${blockIdxNum}].expanded`
    this.setData({ [key]: !msg.blocks[blockIdxNum].expanded })
  },

  async onPreviewFile(e) {
    const { msgIdx, blockIdx } = e.currentTarget.dataset
    const mi = parseInt(msgIdx, 10)
    const bi = parseInt(blockIdx, 10)
    const block = this.data.messages[mi]?.blocks?.[bi]
    // A file card under the reply carries its path itself — no block behind it
    const fromCard = !block && !!e.currentTarget.dataset.filePath
    const filePath = block?.previewFilePath || e.currentTarget.dataset.filePath
    if (!filePath) {
      wx.showToast({ title: '未找到文件路径', icon: 'none' })
      return
    }

    wx.showLoading({ title: '加载文件...' })

    try {
      const relay = require('../../utils/relay')
      const filePreview = require('../../utils/file-preview')
      const res = await relay.readFile(this.data.sessionId, filePath)
      wx.hideLoading()

      if (!res || !res.success || !res.data) {
        wx.showToast({ title: (res && res.error) || '文件读取失败', icon: 'none' })
        return
      }

      // Images and Office / PDF files go to WeChat's own viewers. Everything
      // else — code, Markdown, config, what agents mostly write — has no
      // WeChat viewer (openDocument only does Office and PDF) and is shown
      // as text in the built-in page.
      const file = filePreview.prepare(res.data)
      if (file.kind === 'image') {
        wx.previewImage({ urls: [file.tempPath], current: file.tempPath })
      } else if (file.kind === 'document') {
        wx.openDocument({
          filePath: file.tempPath,
          fileType: file.ext || undefined,
          success: () => {},
          fail: (err) => {
            console.error('[chat] openDocument failed', err)
            wx.showToast({ title: '无法打开文件', icon: 'none' })
          }
        })
      } else if (file.kind === 'text') {
        const app = getApp()
        app.filePreview = { name: res.data.filename, path: filePath, text: file.text, note: file.note }
        wx.navigateTo({ url: '/pages/file-preview/file-preview' })
      } else {
        // zip and the like: nothing on the phone opens them, but WeChat can
        // take the file and forward it to a chat
        require('../../utils/file-open').forwardToChat(res.data)
      }
    } catch (err) {
      wx.hideLoading()
      console.error('[chat] preview file failed', err)
      // A card for a file that is gone is wrong from now on: drop it here and
      // keep it out of the next reload too (a reply's cards are rebuilt from
      // its tool cards every time)
      if (fromCard && /ENOENT|no such file|不存在/i.test(String((err && err.message) || ''))) {
        if (!this._goneFiles) this._goneFiles = new Set()
        this._goneFiles.add(filePath)
        const msg = this.data.messages[mi]
        if (msg) this.setData({ [`messages[${mi}].files`]: (msg.files || []).filter(f => f.path !== filePath) })
      }
      // relay.js rejects a failed request with the server's own reason (and
      // sets `status`): say that, not a line that fits every failure — in
      // words, where the reason is a known one
      wx.showToast({ title: require('../../utils/file-open').errorMessage(err), icon: 'none', duration: 2500 })
    }
  },

  /**
   * Approve a permission request.
   * Dataset: requestId
   */
  onApprove(e) {
    const { requestId } = e.currentTarget.dataset
    if (!requestId) return
    const relay = require('../../utils/relay')
    relay.approvePermission(this.data.sessionId, requestId)
      .then(() => wx.showToast({ title: '已允许', icon: 'success' }))
      .catch(() => wx.showToast({ title: '操作失败', icon: 'none' }))
  },

  /**
   * Deny a permission request.
   * Dataset: requestId
   */
  onDeny(e) {
    const { requestId } = e.currentTarget.dataset
    if (!requestId) return
    const relay = require('../../utils/relay')
    relay.denyPermission(this.data.sessionId, requestId)
      .then(() => wx.showToast({ title: '已拒绝', icon: 'none' }))
      .catch(() => wx.showToast({ title: '操作失败', icon: 'none' }))
  },

  /**
   * Select an option for a multi-choice question in AskUserQuestion.
   * Dataset: requestId, questionIdx, optionLabel
   */
  onSelectOption(e) {
    const { questionIdx, optionLabel } = e.currentTarget.dataset
    if (questionIdx === undefined || !optionLabel) return

    const qi = parseInt(questionIdx, 10)
    const { msgIdx, blockIdx } = e.currentTarget.dataset
    const mi = parseInt(msgIdx, 10)
    const bi = parseInt(blockIdx, 10)
    const messages = this.data.messages
    const msg = messages[mi]
    if (!msg || !msg.blocks || !msg.blocks[bi]) return
    const block = msg.blocks[bi]
    if (block.type !== 'permission') return

    const key = `messages[${mi}].blocks[${bi}].selectedAnswers`
    const updated = { ...block.selectedAnswers }
    updated[qi] = optionLabel
    this.setData({ [key]: updated })
  },

  /**
   * Typed answer for a question that has no options (Deva's ask_user free text).
   * Dataset: msgIdx, blockIdx, questionIdx — value from e.detail.value
   */
  onFreeTextInput(e) {
    const { msgIdx, blockIdx, questionIdx } = e.currentTarget.dataset
    const mi = parseInt(msgIdx, 10)
    const bi = parseInt(blockIdx, 10)
    const qi = parseInt(questionIdx, 10)
    const block = this.data.messages[mi]?.blocks?.[bi]
    if (!block || block.type !== 'permission') return

    const key = `messages[${mi}].blocks[${bi}].selectedAnswers`
    const updated = { ...block.selectedAnswers }
    const text = (e.detail && e.detail.value) || ''
    if (text) updated[qi] = text
    else delete updated[qi]   // emptied the box: it counts as unanswered again
    this.setData({ [key]: updated })
  },

  /**
   * Submit answers for an AskUserQuestion permission block.
   * Dataset: requestId
   */
  async onSubmitAnswers(e) {
    const { msgIdx, blockIdx, requestId: dsRequestId } = e.currentTarget.dataset
    const mi = parseInt(msgIdx, 10)
    const bi = parseInt(blockIdx, 10)
    const messages = this.data.messages
    const msg = messages[mi]
    if (!msg || !msg.blocks || !msg.blocks[bi]) return
    const block = msg.blocks[bi]
    if (block.type !== 'permission') return

    const answers = block.selectedAnswers || {}
    const requestId = dsRequestId || block.requestId || null
    const relay = require('../../utils/relay')

    // Every *required* question needs an answer — an empty selection used to go
    // out as an empty message (SSE path) or as an approval without answers (hub path).
    // Deva's ask_user marks optional questions `required: false`; those may stay blank.
    if ((block.questions || []).some((q, i) => !answers[i] && !(q && q.required === false))) {
      wx.showToast({ title: '请先填写所有必答题', icon: 'none' })
      return
    }

    if (requestId) {
      // Hub permission request — approve with answers
      relay.approvePermission(this.data.sessionId, requestId, { answers })
        .then(() => wx.showToast({ title: '已提交', icon: 'success' }))
        .catch(() => wx.showToast({ title: '提交失败', icon: 'none' }))
    } else {
      // AskUserQuestion from SSE — send answer as user message
      const parts = []
      const questions = block.questions || []
      for (let i = 0; i < questions.length; i++) {
        const q = questions[i]
        const label = answers[i] || ''
        if (!label) continue   // an optional question left blank
        if (questions.length === 1) {
          parts.push(label)
        } else {
          parts.push(`${q.header || 'Q' + (i + 1)}: ${label}`)
        }
      }
      const answerText = parts.join('\n')

      // Mark as submitted so loadMessages won't recreate the block
      if (block.toolId) parser.markQuestionSubmitted(block.toolId)

      // Remove the permission block from display
      const newBlocks = msg.blocks.filter((_, idx) => idx !== bi)
      this.setData({
        messages: messages.map((m, idx) => idx === mi ? { ...m, blocks: newBlocks } : m),
      })

      relay.sendMessage(this.data.sessionId, answerText)
        .then(() => wx.showToast({ title: '已提交', icon: 'success' }))
        .catch(() => {
          // Not delivered: let the next reload bring the card back
          parser.unmarkQuestionSubmitted(block.toolId)
          wx.showToast({ title: '提交失败', icon: 'none' })
        })
    }
  },

  /**
   * Toggle a tool-group's expanded state.
   */
  onToggleToolGroup(e) {
    const { msgIdx, blockIdx } = e.currentTarget.dataset
    const mi = parseInt(msgIdx, 10)
    const bi = parseInt(blockIdx, 10)
    const block = this.data.messages[mi]?.blocks?.[bi]
    if (!block || block.type !== 'tool-group') return
    const key = `messages[${mi}].blocks[${bi}].expanded`
    this.setData({ [key]: !block.expanded })
  },

  /**
   * Toggle an individual tool's expanded state within a tool-group.
   */
  onToggleToolInGroup(e) {
    const { msgIdx, blockIdx, toolIdx } = e.currentTarget.dataset
    const mi = parseInt(msgIdx, 10)
    const bi = parseInt(blockIdx, 10)
    const ti = parseInt(toolIdx, 10)
    const block = this.data.messages[mi]?.blocks?.[bi]
    if (!block || block.type !== 'tool-group') return
    const tool = block.tools[ti]
    if (!tool) return
    const key = `messages[${mi}].blocks[${bi}].tools[${ti}].expanded`
    this.setData({ [key]: !tool.expanded })
  },

  /**
   * Toggle collapsible result for a tool-call (single or in-group).
   */
  onToggleResultCollapse(e) {
    const { msgIdx, blockIdx, toolIdx } = e.currentTarget.dataset
    const mi = parseInt(msgIdx, 10)
    const bi = parseInt(blockIdx, 10)
    const block = this.data.messages[mi]?.blocks?.[bi]
    if (!block) return

    if (block.type === 'tool-group') {
      const ti = parseInt(toolIdx, 10)
      const tool = block.tools[ti]
      if (!tool) return
      const key = `messages[${mi}].blocks[${bi}].tools[${ti}].resultExpanded`
      this.setData({ [key]: !tool.resultExpanded })
    } else if (block.type === 'tool-call') {
      const key = `messages[${mi}].blocks[${bi}].resultExpanded`
      this.setData({ [key]: !block.resultExpanded })
    }
  },

  /**
   * Copy message text to clipboard.
   */
  onCopyMessage(e) {
    const { msgIdx, blockIdx } = e.currentTarget.dataset
    const mi = parseInt(msgIdx, 10)
    const bi = parseInt(blockIdx, 10)
    const block = this.data.messages[mi]?.blocks?.[bi]
    if (!block) return
    const text = block.text || block.resultDisplay || ''
    if (!text) return
    wx.setClipboardData({ data: text, showToast: true })
  },

  /**
   * Toggle timestamp visibility for a message.
   */
  onToggleMsgTime(e) {
    const idx = parseInt(e.currentTarget.dataset.msgIdx, 10)
    this.setData({
      visibleTimeIdx: this.data.visibleTimeIdx === idx ? -1 : idx,
    })
  },

  /**
   * Toggle thinking block collapse in messages.
   */
  onToggleThinking(e) {
    const { msgIdx, blockIdx } = e.currentTarget.dataset
    const mi = parseInt(msgIdx, 10)
    const bi = parseInt(blockIdx, 10)
    const msg = this.data.messages[mi]
    const block = msg?.blocks?.[bi]
    if (!block || block.type !== 'thinking') return
    const isLiveAutoOpen = this.data.thinking && msg.id === this.data.lastAgentId && block._isLatestThinking && !block._userCollapsed
    const isOpen = !block.collapsed || isLiveAutoOpen
    this.setData({
      [`messages[${mi}].blocks[${bi}].collapsed`]: isOpen,
      [`messages[${mi}].blocks[${bi}]._userCollapsed`]: isOpen,
    })
  },

  // ── Session control ──

  /**
   * Abort the current session / running task.
   */
  onAbort() {
    if (this.data.aborting) return
    this.setData({ aborting: true })
    this._aborted = true
    const relay = require('../../utils/relay')
    relay.abortSession(this.data.sessionId)
      .then(async () => {
        this.setData({ aborting: false, thinking: false })
        this._syncMascot()
        wx.showToast({ title: '已中断', icon: 'none' })
        await this.loadMessages()
      })
      .catch((err) => {
        this.setData({ aborting: false, thinking: false })
        this._syncMascot()
        // A server that answered "no" (a ZCode session the desktop would not
        // stop, a hub that is offline) is worth a line — in silence the answer
        // just seemed to carry on
        if (err && err.status) {
          wx.showToast({ title: require('../../utils/file-open').errorMessage(err).slice(0, 40), icon: 'none', duration: 2500 })
        }
      })
  },

  /**
   * How the next message is taken while the agent is still answering — the
   * chip beside the input (agents with sendNow). The pick is for the next
   * message only: 立即发送 cuts the running answer short, and that should
   * never be a standing setting.
   */
  onPickSendMode() {
    if (!this.data.caps.sendNow) return
    wx.showActionSheet({
      itemList: SEND_MODES.map((m) => m.item),
      success: (res) => {
        const mode = SEND_MODES[res.tapIndex]
        if (mode) this._setSendMode(mode.key)
      },
    })
  },

  _setSendMode(key) {
    const mode = SEND_MODES.find((m) => m.key === key) || SEND_MODES[0]
    this.setData({ sendMode: mode.key, sendModeLabel: mode.label })
  },

  /**
   * A tap on a message that is waiting (「排队中」): while the agent is
   * answering, deliver that one now — it cuts the answer short; with the
   * queue put on hold by a stop, let the waiting messages run again.
   */
  onQueuedTap(e) {
    const queueItemId = e.currentTarget.dataset.id
    if (!this.data.caps.sendNow || !queueItemId) return
    const relay = require('../../utils/relay')
    const fileOpen = require('../../utils/file-open')
    const sessionId = this.data.sessionId
    const answering = !!this.data.thinking
    wx.showActionSheet({
      itemList: [answering ? '立即发送这条（会中断当前回答）' : '继续发送排队中的消息'],
      success: async (res) => {
        try {
          if (answering) await relay.sendQueuedNow(sessionId, queueItemId)
          else await relay.resumeQueue(sessionId)
          await this.loadMessages()
        } catch (err) {
          // The agent's own reason for not taking it is worth reading
          wx.showToast({ title: fileOpen.errorMessage(err).slice(0, 40), icon: 'none', duration: 2500 })
        }
      },
    })
  },

  // ── Image attachment ──

  /**
   * Choose an image from the device to attach to the next message.
   */
  async onChooseImage() {
    if (!this.data.caps.attachments) return  // agent can't receive uploads
    this.setData({ showActionMenu: false })
    const remaining = 9 - (this.data.selectedImages || []).length
    if (remaining <= 0) {
      wx.showToast({ title: '最多选择 9 张图片', icon: 'none' })
      return
    }
    const relay = require('../../utils/relay')
    try { await relay.ensurePrivacyAuthorize() } catch { return }
    wx.chooseMedia({
      count: remaining,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success: async (res) => {
        const files = res.tempFiles || []
        if (files.length === 0) return
        try {
          const added = []
          for (const file of files) {
            if (!file || !file.tempFilePath) continue
            const compressed = await compressImageIfNeeded(file.tempFilePath, file.size || 0)
            const base64 = await readFileAsBase64(compressed.path)
            added.push({
              path: compressed.path,
              base64,
              size: compressed.size || file.size || 0,
            })
          }
          if (added.length > 0) {
            this.setData({
              selectedImages: [...(this.data.selectedImages || []), ...added],
            })
          }
        } catch (err) {
          console.error('Failed to read image file', err)
          wx.showToast({ title: '图片读取失败', icon: 'none' })
        }
      },
    })
  },

  /**
   * Remove one selected image attachment by index (or all if no index).
   */
  onRemoveImage(e) {
    const idx = e && e.currentTarget && e.currentTarget.dataset ? e.currentTarget.dataset.index : undefined
    if (typeof idx === 'number') {
      const next = (this.data.selectedImages || []).filter((_, i) => i !== idx)
      this.setData({ selectedImages: next })
    } else {
      this.setData({ selectedImages: [] })
    }
  },

  /**
   * Pick a file from a WeChat chat to attach to the next message. It is sent
   * as-is: the computer stores it and the agent reads it by path.
   */
  onChooseFile() {
    if (!this.data.caps.attachments) return
    this.setData({ showActionMenu: false })
    const remaining = 9 - (this.data.selectedFiles || []).length
    if (remaining <= 0) {
      wx.showToast({ title: '最多选择 9 个文件', icon: 'none' })
      return
    }
    // wx.chooseMessageFile is a privacy API like the image picker: the
    // official privacy prompt has to be settled before it can open
    const relay = require('../../utils/relay')
    relay.ensurePrivacyAuthorize()
      .then(() => this._pickFiles(remaining))
      .catch(() => {})   // privacy prompt declined — nothing to pick
  },

  _pickFiles(count) {
    wx.chooseMessageFile({
      count,
      type: 'file',
      success: (res) => {
        const added = (res.tempFiles || []).filter((f) => f && f.path && f.name).map(describeFile)
        if (added.length > 0) this.setData({ selectedFiles: [...(this.data.selectedFiles || []), ...added] })
      },
      fail: (err) => {
        // Backing out is not an error; anything else must be said out loud,
        // or the button just looks dead. errno 112 means the privacy guide
        // does not list 「收集你选中的文件」, which disables this API.
        const msg = String((err && err.errMsg) || '') || '无法打开文件选择'
        if (/cancel/i.test(msg)) return
        console.warn('[chat] chooseMessageFile failed', msg, err && err.errno)
        wx.showModal({
          title: '无法选择文件',
          content: (err && err.errno === 112) || /not declared/.test(msg)
            ? '微信要求先在小程序后台声明「收集你选中的文件」：设置 → 服务内容声明 → 用户隐私保护指引。补上后约 5 分钟生效。'
            : /privacy/i.test(msg)
              ? '需要先同意隐私协议，才能选择文件'
              : msg,
          showCancel: false,
        })
      },
    })
  },

  /** Browse the computer's folders — where an agent's images and files can be opened. */
  onOpenComputerFiles() {
    this.setData({ showActionMenu: false })
    wx.navigateTo({ url: `/pages/computer-files/computer-files?sessionId=${encodeURIComponent(this.data.sessionId || '')}` })
  },

  /** Remove one selected file by index (or all if no index). */
  onRemoveFile(e) {
    const idx = e && e.currentTarget && e.currentTarget.dataset ? e.currentTarget.dataset.index : undefined
    if (typeof idx === 'number') {
      this.setData({ selectedFiles: (this.data.selectedFiles || []).filter((_, i) => i !== idx) })
    } else {
      this.setData({ selectedFiles: [] })
    }
  },

  /** Open a selected file where WeChat can (Office, PDF, and a few others). */
  onOpenSelectedFile(e) {
    const idx = e && e.currentTarget && e.currentTarget.dataset ? e.currentTarget.dataset.index : undefined
    const file = (this.data.selectedFiles || [])[idx]
    if (!file || !file.path) return
    wx.openDocument({
      filePath: file.path,
      showMenu: true,
      fail: () => wx.showToast({ title: '这个格式无法在微信里预览', icon: 'none' }),
    })
  },

  // ── Quick commands ──

  onToggleActionMenu() {
    this.setData({ showActionMenu: !this.data.showActionMenu })
  },

  onShowShortcuts() {
    try {
      const list = wx.getStorageSync('quick_commands') || []
      this.setData({ shortcutList: list, showShortcutPopup: true, showActionMenu: false, editingShortcut: null, editingIndex: -1 })
    } catch {
      this.setData({ shortcutList: [], showShortcutPopup: true, showActionMenu: false, editingShortcut: null, editingIndex: -1 })
    }
  },

  onCloseShortcuts() {
    this.setData({ showShortcutPopup: false, editingShortcut: null, editingIndex: -1 })
  },

  onUseShortcut(e) {
    const idx = e.currentTarget.dataset.index
    const text = this.data.shortcutList[idx].text
    this.setData({ showShortcutPopup: false, inputText: text })
  },

  onAddShortcut() {
    this.setData({ editingShortcut: { name: '', text: '' }, editingIndex: -1 })
  },

  onEditShortcut(e) {
    const idx = e.currentTarget.dataset.index
    const item = this.data.shortcutList[idx]
    this.setData({ editingShortcut: { name: item.name, text: item.text }, editingIndex: idx })
  },

  onDeleteShortcut(e) {
    const idx = e.currentTarget.dataset.index
    const list = this.data.shortcutList
    list.splice(idx, 1)
    wx.setStorageSync('quick_commands', list)
    this.setData({ shortcutList: list })
    wx.showToast({ title: '已删除', icon: 'none' })
  },

  onSaveShortcut() {
    const { name, text } = this.data.editingShortcut
    if (!text.trim()) {
      wx.showToast({ title: '请输入指令内容', icon: 'none' })
      return
    }
    const list = this.data.shortcutList
    const entry = { name: name.trim() || text.trim().slice(0, 10), text: text.trim() }
    if (this.data.editingIndex === -1) {
      list.push(entry)
    } else {
      list[this.data.editingIndex] = entry
    }
    wx.setStorageSync('quick_commands', list)
    this.setData({ shortcutList: list, editingShortcut: null, editingIndex: -1 })
    wx.showToast({ title: '已保存', icon: 'none' })
  },

  onCancelEditShortcut() {
    this.setData({ editingShortcut: null, editingIndex: -1 })
  },

  onShortcutInput(e) {
    const field = e.currentTarget.dataset.field
    this.setData({ [`editingShortcut.${field}`]: e.detail.value })
  },

  onPreviewImage(e) {
    const { url, msgId, from } = e.currentTarget.dataset
    if (!url) return
    let urls = [url]
    if (from === 'selected') {
      const list = (this.data.selectedImages || []).map((img) => img.path).filter(Boolean)
      if (list.length > 0) urls = list
    } else if (msgId) {
      const msg = (this.data.messages || []).find((m) => m && m.id === msgId)
      const list = (msg && Array.isArray(msg.attachments) ? msg.attachments : [])
        .map((att) => att.previewUrl || att.path)
        .filter(Boolean)
      if (list.length > 0) urls = list
    }
    wx.previewImage({ urls, current: url })
  },

  // ── Helpers ──

  /**
   * Collapse each TURN's process behind ONE toggle row. A turn = the run of
   * agent messages between two user messages. Blocks of the turn's earlier
   * messages (their text is just intermediate narration) are MOVED into the
   * turn's last message, and the emptied messages hidden — so a 15-message
   * turn shows one 「中间过程 · N 步」 row instead of 15. Expanding shows
   * texts + tools in original chronological order.
   * While a turn is live (thinking && lastAgentId) blocks render inline.
   * Preserves user-opened toggles across reloads (keyed by message id).
   * `queuedCount` is how many user messages are still waiting in the queue
   * (loadMessages counts them on the raw rows; elsewhere the committed value).
   */
  _applyProcessFlags(messages, queuedCount = this.data.queuedCount) {
    const prevOpen = {}
    ;(this.data.messages || []).forEach((m) => {
      if (m && m.id) prevOpen[m.id] = !!m.processOpen
    })

    let lastAgentId = ''
    let run = [] // agent messages of the current turn
    let trailingUsers = 0 // user messages after the last agent message
    const flushRun = () => {
      if (!run.length) { run = []; return }
      const last = run[run.length - 1]
      const moved = []
      for (const m of run) {
        m._hidden = false
        if (m === last || !m.blocks) continue
        const keep = []
        for (const b of m.blocks) {
          // permission cards stay interactive in their own message
          if (b.type === 'permission') keep.push(b)
          else moved.push(b)
        }
        m.blocks = keep
        m._hidden = keep.length === 0
      }
      if (moved.length && last.blocks) {
        // moved blocks first: they happened before the last message's own
        // blocks, and the final text stays last overall
        last.blocks = [...moved, ...last.blocks]
      }
      run = []
    }
    for (const msg of messages) {
      if (!msg) continue
      if (msg.role === 'user') { flushRun(); trailingUsers++ }
      else if (msg.role === 'agent') { run.push(msg); lastAgentId = msg.id; trailingUsers = 0 }
    }
    flushRun()
    // A turn that has started but not produced an agent message yet has NO
    // live message: the list ends with the user message that started it (a
    // turn begun in the terminal, or a reload that landed before the first
    // reply). Left alone, lastAgentId named the previous turn's last reply,
    // which then showed as 「处理中」 with a stale ticker. Queued messages sit
    // at the very end and have started nothing, so they don't count.
    if (trailingUsers > (Number(queuedCount) || 0)) lastAgentId = ''

    const tailSnippet = (str, maxChars = 120) => {
      const clean = String(str || '').replace(/\r/g, '').trim()
      if (!clean) return ''
      const lines = clean.split('\n').map((l) => l.trim()).filter(Boolean)
      const tail = lines.slice(-2).join(' ')
      return tail.length > maxChars ? '…' + tail.slice(-maxChars) : tail
    }

    for (const msg of messages) {
      if (!msg || !msg.blocks) continue
      let lastTextIdx = -1
      let lastThinkingIdx = -1
      msg.blocks.forEach((b, i) => {
        if (b.type === 'text') lastTextIdx = i
        if (b.type === 'thinking') lastThinkingIdx = i
      })
      let procCount = 0
      let latestThinking = null
      const liveTools = []
      // The files this turn produced get a card of their own, under the reply:
      // a collapsed process section is no place for the picture someone asked for
      const files = []
      const seenFiles = {}
      const keepFile = (t) => {
        const list = (t && t.previewFilePaths && t.previewFilePaths.length) ? t.previewFilePaths
          : (t && t.hasPreviewableFile && t.previewFilePath) ? [t.previewFilePath] : []
        for (const p of list) {
          if (!p || seenFiles[p]) continue
          // a path that was only mentioned in some output is no deliverable, and
          // one already found missing on this page stays away
          if (t.previewSource === 'mention' || (this._goneFiles && this._goneFiles.has(p))) continue
          const ext = extOf(p)
          const wanted = MEDIA_EXTS.indexOf(ext) >= 0 || (t.previewSource === 'command' && DOCUMENT_TEXT_EXTS.indexOf(ext) >= 0)
          if (!wanted) continue
          // claimed only once it is a card: a mere mention must not reserve the
          // path ahead of the command that actually wrote it
          seenFiles[p] = true
          files.push({ path: p, name: p.split('/').pop(), ext: ext.toUpperCase() || 'FILE' })
        }
      }
      msg.blocks.forEach((b) => {
        keepFile(b)
        if (b.type === 'tool-group' && Array.isArray(b.tools)) b.tools.forEach(keepFile)
      })
      msg.blocks.forEach((b, i) => {
        b._isProc = b.type !== 'text' && b.type !== 'permission'
        // Narration between tools is process too — only the newest paragraph
        // (lastTextIdx) stays inline while the turn is live, so a long run
        // shows one rolling line instead of piling every one up; once the
        // reply lands it is that reply, and everything before folds behind
        // 「中间过程」. Expanded, all paragraphs show in order.
        b._isInterText = b.type === 'text' && i !== lastTextIdx
        if (b._isInterText) b._isProc = true
        b._isLatestThinking = b.type === 'thinking' && i === lastThinkingIdx
        if (b.type === 'tool-group' && Array.isArray(b.tools)) {
          const total = b.tools.length
          b.tools.forEach((t, ti) => {
            t._showLive = ti >= total - 4 || t.state === 'running'
          })
        }
        if (b._isProc) {
          procCount++
          if (b.type === 'thinking') {
            const snippet = tailSnippet(b.text, 120)
            if (snippet) latestThinking = { kind: 'thinking', text: snippet }
          } else if (b.type === 'tool-call') {
            liveTools.push({ kind: 'tool', toolId: b.toolId || '', state: b.state || 'completed', name: b.name || 'Tool', summary: b.paramSummary || '' })
          } else if (b.type === 'tool-group' && Array.isArray(b.tools)) {
            b.tools.forEach((t) => {
              liveTools.push({ kind: 'tool', toolId: t.toolId || '', state: t.state || 'completed', name: t.name || 'Tool', summary: t.paramSummary || '' })
            })
          }
        }
      })
      msg.hasProcess = procCount > 0
      msg.procCount = procCount
      // Always keep the latest thinking summary on top + up to 2 latest tools below
      msg.liveItems = [...(latestThinking ? [latestThinking] : []), ...liveTools.slice(-2)]
      msg.files = files.slice(-MAX_FILE_CARDS)
      msg.processOpen = !!prevOpen[msg.id]
    }
    this._lastAgentId = lastAgentId
    this._verifyFileCards(messages)
    return messages
  },

  /**
   * A file card is a guess made from tool output — a log line can read like a
   * file being written. Ask the computer which of the guessed files really
   * exist: each path is asked once and remembered, and a missing one loses
   * its card for good (_goneFiles keeps it out of the next reload too).
   */
  _verifyFileCards(messages) {
    if (!this._fileKnown) this._fileKnown = new Map()
    const unknown = []
    for (const m of messages || []) {
      for (const f of (m && m.files) || []) {
        if (!this._fileKnown.has(f.path) && unknown.indexOf(f.path) < 0) unknown.push(f.path)
      }
    }
    if (!unknown.length) return
    // asked once per load: a slow link must not pile up the same question
    for (const p of unknown) this._fileKnown.set(p, true)
    const relay = require('../../utils/relay')
    relay.computerFilesExist(unknown, this.data.sessionId)
      .then((res) => {
        const files = (res && res.files) || {}
        const gone = unknown.filter(p => files[p] === false)
        for (const p of unknown) this._fileKnown.set(p, files[p] !== false)
        // The cards were on the page before this answer (built from the tool
        // cards on load); a confirmed one may have landed after the page's
        // own scrollToBottom, growing it below the fold — whoever was at the
        // bottom is taken along, else the view sits a card short of the end
        // with 「一键到底」lit for a page nobody scrolled away from
        if (this._isNearBottom && !gone.length) this.scrollToBottom(false)
        if (!gone.length) return
        if (!this._goneFiles) this._goneFiles = new Set()
        for (const p of gone) this._goneFiles.add(p)
        const patch = {}
        ;(this.data.messages || []).forEach((m, i) => {
          if (!m || !Array.isArray(m.files) || !m.files.some(f => gone.indexOf(f.path) >= 0)) return
          m.files = m.files.filter(f => gone.indexOf(f.path) < 0)
          patch[`messages[${i}].files`] = m.files
        })
        if (Object.keys(patch).length) this.setData(patch)
      })
      .catch(() => {
        // not answered (old connector, dead link): ask again on the next load
        for (const p of unknown) this._fileKnown.delete(p)
      })
  },

  onToggleProcess(e) {
    const id = e.currentTarget.dataset.msgId
    const idx = this.data.messages.findIndex((m) => m.id === id)
    if (idx < 0) return
    this.setData({ [`messages[${idx}].processOpen`]: !this.data.messages[idx].processOpen })
  },

  _measureViewport() {
    wx.createSelectorQuery()
      .select('.chat-messages')
      .boundingClientRect((rect) => {
        if (rect) this._viewportHeight = rect.height
      })
      .exec()
  },

  // Diagnostics for the automator (dev only; harmless in production)
  async __probe(scrollTo) {
    if (typeof scrollTo === 'number') {
      this.setData({ anchorScrollTop: scrollTo })
      await new Promise((r) => setTimeout(r, 900))
    }
    const rect = await new Promise((resolve) => {
      wx.createSelectorQuery().select('.chat-messages').boundingClientRect(resolve).exec()
    })
    const last = this._lastScroll || null
    const relay = require('../../utils/relay')
    return { viewportCached: this._viewportHeight, rectH: rect && rect.height, isNearBottom: this._isNearBottom, showJump: this.data.showJumpBottom, lastScroll: last, msgs: (this.data.messages || []).length,
      linkState: relay.linkState(), mascotState: this.data.mascotState, statusText: this.data.statusText }
  },

  // Diagnostics: run the mascot verdict for a given link state and read it back
  __syncMascotProbe(link) {
    this._syncMascot(link)
    return { mascotState: this.data.mascotState, statusText: this.data.statusText }
  },

  onTapJumpBottom() {
    // Tapping 「一键到底」is an explicit "take me to the end": pin right
    // away, then glide. scroll-into-view is a no-op when the anchor is
    // already on screen (content grew under a parked viewport and left the
    // pill lit on a page at its end) — the pin is what clears it in that
    // case; the next scroll event re-judges from live geometry either way.
    this._isNearBottom = true
    if (this.data.showJumpBottom) this.setData({ showJumpBottom: false })
    this.scrollToBottom(true)
  },

  scrollToBottom(animated = true) {
    setTimeout(() => {
      // Anchor on the trailing spacer, not the last message: with a long
      // last message scroll-into-view aligns its *top* with the viewport,
      // so the "bottom" scroll landed mid-content and visually glided a
      // long way. The spacer always sits at the true bottom, and landing
      // there keeps the at-bottom check in onScroll consistent.
      //
      // Streaming micro-corrections (already near bottom, content grew a
      // little) must jump INSTANTLY — an animated glide after every reload
      // reads as the view being "pulled around". Animation is only for big
      // jumps (send, page enter).
      const id = 'bottom-anchor'
      // Mark this scroll as programmatic so onScroll doesn't treat the
      // animation's intermediate positions as the user leaving the bottom.
      this._programmaticScrollUntil = Date.now() + (animated ? 600 : 150)
      this.setData({ scrollAnimated: animated, scrollToId: id })
      // Clear after scroll completes so it doesn't stick around
      setTimeout(() => {
        if (this.data.scrollToId === id) {
          this.setData({ scrollToId: '' })
        }
      }, 300)
    }, 50)
  },

  _updateSelection(ids) {
    const updates = { selectedIds: ids }
    this.data.messages.forEach((m, i) => {
      updates[`messages[${i}]._selected`] = ids.indexOf(m.id) >= 0
    })
    this.setData(updates)
  },

  onLongPressMessage(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    this.setData({ selecting: true, showActionMenu: false })
    this._updateSelection([id])
  },

  onTapMessage(e) {
    if (!this.data.selecting) return
    const id = e.currentTarget.dataset.id
    if (!id) return
    const ids = this.data.selectedIds.slice()
    const idx = ids.indexOf(id)
    if (idx >= 0) {
      ids.splice(idx, 1)
    } else {
      ids.push(id)
    }
    this._updateSelection(ids)
  },

  onSelectAll() {
    const ids = this.data.messages.map(m => m.id).filter(Boolean)
    this._updateSelection(ids)
  },

  onCancelSelect() {
    const updates = { selecting: false, selectedIds: [] }
    this.data.messages.forEach((m, i) => {
      updates[`messages[${i}]._selected`] = false
    })
    this.setData(updates)
  },

  async onShareSelected() {
    if (this.data.selectedIds.length === 0) {
      wx.showToast({ title: '请先选择消息', icon: 'none' })
      return
    }
    const selected = this.data.messages.filter(m => m._selected)
    // Clear selection
    const updates = { selecting: false, selectedIds: [] }
    this.data.messages.forEach((m, i) => {
      updates[`messages[${i}]._selected`] = false
    })
    this.setData(updates)

    wx.showLoading({ title: '准备分享...' })
    try {
      const relay = require('../../utils/relay')
      const res = await relay.uploadShare({
        name: this._sessionName || '对话',
        agent: 'Claude',
        messages: selected,
      })
      wx.hideLoading()
      this._lastShareId = res.id
      console.log('[chat] share uploaded, shareId:', res.id)
      wx.navigateTo({ url: `/pages/share-preview/share-preview?shareId=${res.id}` })
    } catch (e) {
      wx.hideLoading()
      console.error('[chat] share upload failed', e)
      wx.showModal({
        title: '分享失败',
        content: '上传对话失败，请检查网络连接或COS配置。只能保存图片到相册。',
        showCancel: true,
        cancelText: '取消',
        confirmText: '保存图片',
        success: (r) => {
          if (r.confirm) {
            const payload = { name: this._sessionName || '对话', path: '', agent: 'Claude', messages: selected }
            wx.setStorageSync('share_messages', payload)
            wx.navigateTo({ url: '/pages/share-preview/share-preview' })
          }
        },
      })
    }
  },

  _doExport(messages) {
    if (this._exporting) return
    this._exporting = true

    const query = wx.createSelectorQuery()
    query.select('#exportCanvas').fields({ node: true, size: true }).exec((res) => {
      if (!res || !res[0]) {
        this._exporting = false
        return
      }
      const canvas = res[0].node
      const theme = require('../../utils/theme')
      const wp = theme.readWallpaper()
      const wallpaper = wp.type === 'preset' ? wp.id : ''
      const config = { width: 750, wallpaper, cardMode: this.data.cardMode, maxMsgPerSession: 30, maxTextLen: 500 }
      try {
        const { layoutAndPaint } = require('../../utils/canvas-renderer')
        layoutAndPaint([{ name: this._sessionName || '对话', path: '', agent: 'Claude', messages }], canvas, config)
      } catch (e) {
        this._exporting = false
        console.error('[chat] export render failed', e)
        wx.showToast({ title: '渲染失败', icon: 'none' })
        return
      }
      setTimeout(() => {
        const relay = require('../../utils/relay')
        wx.canvasToTempFilePath({
          canvas,
          success: async (imgRes) => {
            this._exporting = false
            try { await relay.ensurePrivacyAuthorize() } catch { return }
            wx.saveImageToPhotosAlbum({
              filePath: imgRes.tempFilePath,
              success: () => {
                wx.showModal({ title: '已保存到相册', content: '可以去微信发图给朋友分享', showCancel: false, confirmText: '好的' })
              },
              fail: (err) => {
                if (err.errMsg && err.errMsg.indexOf('auth deny') >= 0) {
                  wx.showModal({
                    title: '需要相册权限', content: '请在设置中允许访问相册', confirmText: '去设置',
                    success: (r) => { if (r.confirm) wx.openSetting() },
                  })
                } else {
                  wx.showToast({ title: '保存失败', icon: 'none' })
                }
              },
            })
          },
          fail: () => {
            this._exporting = false
            wx.showToast({ title: '导出失败', icon: 'none' })
          },
        })
      }, 300)
    })
  },

  // ── Share chat (enter selection mode) ──

  onNoop() {},

  onExportChat() {
    const msgs = this.data.messages || []
    if (msgs.length === 0) {
      wx.showToast({ title: '没有消息可分享', icon: 'none' })
      return
    }
    this.setData({ showActionMenu: false, selecting: true, selectedIds: [] })
  },
})

/**
 * Chat page — structured block rendering
 *
 * Each parsed message contains a `blocks` array with typed objects:
 *   - { type: 'text', text, segments }
 *   - { type: 'tool-call', toolId, name, input, inputDisplay, state, result, resultDisplay, expanded, diff, isError }
 *   - { type: 'permission', requestId, tool, input, questions, selectedAnswers }
 */

const { createParser, formatTime, isObject, generateId, unwrapEnvelope, extractToolResultText } = require('../../utils/message-parser')
const { PROVIDERS, DEFAULT_CAPS, providerOf, capsOf, kindLabel } = require('../../utils/providers')
const imageCache = require('../../utils/image-cache')

// Create a parser instance for this page
const parser = createParser()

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

function isImageExt(ext) {
  return ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'].includes(ext)
}

// ── Page ──

Page({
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
    thinkingSeconds: 0,
    sending: false,
    scrollToId: '',
    scrollAnimated: true,
    anchorScrollTop: 0, // only written when compensating a history prepend
    lastAgentId: '', // live agent message id (streaming display)
    aborting: false,
    uploading: false,
    selectedImages: [], // [{ path, base64, size }]
    remoteControlled: false,
    yoloMode: false,
    queuedCount: 0,
    wallpaperClass: '',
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
    visibleTimeIdx: -1,
    shareImagePath: '',
    selecting: false,
    selectedIds: [],
    loadingMore: false,
  },

  // Thinking timer (not reactive, stored on page instance)
  _thinkingTimer: null,
  _thinkingStartTime: 0,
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
      if (x.type !== y.type || x.state !== y.state || x.text !== y.text ||
          x.expanded !== y.expanded || x._isProc !== y._isProc ||
          x._isLatestThinking !== y._isLatestThinking ||
          x.resultDisplay !== y.resultDisplay || x.hidden !== y.hidden) return false
      if (x.type === 'tool-group') {
        const xt = x.tools || [], yt = y.tools || []
        if (xt.length !== yt.length) return false
        for (let j = 0; j < xt.length; j++) {
          if (xt[j].toolId !== yt[j].toolId || xt[j].state !== yt[j].state ||
              xt[j].expanded !== yt[j].expanded || xt[j]._showLive !== yt[j]._showLive ||
              xt[j].resultDisplay !== yt[j].resultDisplay) return false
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
      this.setData({ messages: next, ...extraData })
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
      this.setData(patch)
    }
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
    const viewportHeight = this._viewportHeight
    const atBottom = !!viewportHeight && scrollTop + viewportHeight >= scrollHeight - 60

    // Unpin on ANY upward movement, however slow. bindscroll fires per
    // frame during a drag, so a single event's deltaY is small — the old
    // `deltaY < -50` unpin only caught fast flicks, and slow reading
    // scrolls kept auto-follow enabled, so every reload during streaming
    // yanked the view back down.
    //  - finger-down drag (deltaY < 0 while _userDragging) → slow scrolls,
    //    even inside the bottom epsilon
    //  - deltaY < -50 → fast flicks + momentum after the finger lifts
    const draggingUp = this._userDragging && deltaY !== undefined && deltaY < 0
    const flickUp = deltaY !== undefined && deltaY < -50

    // Outside those gestures, geometry is authoritative (covers any scroll
    // speed and environments where deltaY is undefined) — EXCEPT while our
    // own scrollToBottom animation passes through non-bottom positions.
    const animating = Date.now() < (this._programmaticScrollUntil || 0)

    if (draggingUp || flickUp) {
      this._isNearBottom = false
    } else if (!animating) {
      this._isNearBottom = atBottom
    }

    // Clear stale scrollToId so setData doesn't re-trigger it
    if (this.data.scrollToId && !this._isNearBottom) {
      this.setData({ scrollToId: '' })
    }
  },

  onLoad(options) {
    const sessionId = options.sessionId || ''
    this._sessionName = decodeURIComponent(options.name || '对话')
    // Provider fallback from URL (spawn/resume navigation); overwritten by
    // the authoritative session detail on first loadMessages()
    const urlProvider = PROVIDERS[options.provider]
    this.setData({
      sessionId,
      ...(urlProvider ? { provider: urlProvider.key, providerLabel: urlProvider.label } : {}),
    })
    wx.setNavigationBarTitle({ title: this._sessionName })

    // Load wallpaper
    try {
      const wp = wx.getStorageSync('chat_wallpaper')
      if (wp) {
        if (wp.type === 'preset') this.setData({ wallpaperClass: wp.id })
        else if (wp.type === 'custom') this.setData({ wallpaperCustomPath: wp.path })
      }
    } catch {}

    // Load card mode
    this.setData({ cardMode: wx.getStorageSync('chat_card_style') === '1' })

    const relay = require('../../utils/relay')
    if (!relay.isConnected()) {
      if (!relay.autoConnect((msg) => this.onWsEvent(msg))) {
        wx.redirectTo({ url: '/pages/setup/setup' })
        return
      }
    } else {
      relay.autoConnect((msg) => this.onWsEvent(msg))
    }
    relay.onPhoneAction((msg) => this.onPhoneAction(msg))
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
    relay.onPhoneAction((msg) => this.onPhoneAction(msg))
    // Re-measure viewport — keyboard show/hide during previous session
    // invalidates the cached height and misfires near-bottom detection
    this._measureViewport()
    // WeChat invokes onShow immediately after onLoad — don't fire a duplicate
    // 50-message reload on page entry; only reload when returning from background/subpage.
    if (this._skipFirstShowLoad) {
      this._skipFirstShowLoad = false
    } else if (relay.isReady()) {
      this.loadMessages()
    }
  },

  onHide() {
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
    this.stopThinkingTimer()
    if (this._reloadTimer) { clearTimeout(this._reloadTimer); this._reloadTimer = null }
    if (this._detailTimer) { clearTimeout(this._detailTimer); this._detailTimer = null }
    if (this._saveCacheTimer) { clearTimeout(this._saveCacheTimer); this._saveCacheTimer = null }
  },

  /**
   * Load all messages from the hub API, parse into structured blocks,
   * and pair tool_results with their tool-calls.
   */
  async loadMessages() {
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
      this._applyProcessFlags(merged)

      // Detect queued messages (user messages with invokedAt === null)
      let queuedCount = 0
      for (const m of raw) {
        const unwrapped = unwrapEnvelope(m)
        if (unwrapped && unwrapped.role === 'user' && m.invokedAt === null && m.status !== 'failed') {
          queuedCount++
        }
      }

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
          }
          if (JSON.stringify(caps) !== JSON.stringify(this.data.caps)) {
            this.setData({ caps })
          }
        }

        if (pendingKeys.length > 0) {
          // Auto-approve if YOLO mode is on
          if (this.data.yoloMode) {
            for (const reqId of pendingKeys) {
              try { await relay.approvePermission(this.data.sessionId, reqId) } catch {}
            }
            // Reload after auto-approving
            setTimeout(() => this.loadMessages(), 500)
            return
          }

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
              questions: [],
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
      } catch {}

      // Protect just-sent user messages from being wiped by a reload that
      // races ahead of the server persisting them (zcode writes async).
      // If the current list ends with a local user message that the server
      // response doesn't yet contain, keep it appended.
      if (this.data.messages.length > 0) {
        const lastMsg = this.data.messages[this.data.messages.length - 1]
        if (lastMsg && lastMsg.role === 'user' && String(lastMsg.id || '').startsWith('local_')) {
          const hasNewUser = merged.length > 0 && merged[merged.length - 1] &&
            merged[merged.length - 1].role === 'user' &&
            merged[merged.length - 1].text === lastMsg.text
          if (!hasNewUser) merged.push(lastMsg)
        }
      }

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
      if (!this.data.aborting && !this._aborted) {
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
          this.setData({ thinking: true, thinkingSeconds: 0 })
          this.startThinkingTimer()
        } else if (!isActive && this.data.thinking) {
          this.stopThinkingTimer()
          this.setData({ thinking: false })
          // Turn finished — intermediate blocks hide themselves via the
          // render condition (!_isProc || processOpen || live); no data
          // mutation needed here.
        }
      }
    } catch (e) {
      console.error('[chat] loadMessages failed', e)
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
        this._applyProcessFlags(cached.messages)
        this.setData({ messages: cached.messages, lastAgentId: this._lastAgentId || '' })
        this.scrollToBottom()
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

      // Auto-approve in YOLO mode
      if (pendingKeys.length > 0 && this.data.yoloMode) {
        for (const reqId of pendingKeys) {
          try { await relay.approvePermission(this.data.sessionId, reqId) } catch {}
        }
        this._scheduleSessionDetailRefresh(400)
        return
      }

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
            questions: [],
            selectedAnswers: {},
          }
        })
        list.push({ id: 'pending-perms', role: 'agent', timeStr: '', blocks: permBlocks })
      }

      const extra = {}
      if (remoteControlled !== this.data.remoteControlled) extra.remoteControlled = remoteControlled
      this._commitMessages(list, extra)

      if (!this.data.aborting && !this._aborted && sess.thinking != null) {
        const isActive = !!sess.thinking
        if (isActive && !this.data.thinking) {
          this.setData({ thinking: true, thinkingSeconds: 0 })
          this.startThinkingTimer()
        } else if (!isActive && this.data.thinking) {
          this.stopThinkingTimer()
          this.setData({ thinking: false })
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
      for (const blk of contentArr) {
        if (!isObject(blk) || blk.type !== 'tool_result' || !blk.tool_use_id) continue
        const targetId = blk.tool_use_id
        const resultDisplay = extractToolResultText(blk.content)
        const isError = !!blk.is_error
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
        this.setData(patch)
        this._scheduleSaveCache()
      }
      return
    }

    // Case 2: user message echo — replace optimistic local_* bubble or append
    if (parsed.role === 'user') {
      imageCache.enrichMessagesWithLocalImages([parsed])
      const lastIdx = cur.length - 1
      const last = cur[lastIdx]
      if (last && last.role === 'user' && String(last.id || '').startsWith('local_') && last.text === parsed.text) {
        if ((!parsed.attachments || parsed.attachments.length === 0) && last.attachments && last.attachments.length > 0) {
          parsed.attachments = last.attachments
        }
        this.setData({ [`messages[${lastIdx}]`]: parsed })
      } else {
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
        extra.thinkingSeconds = 0
        this.startThinkingTimer()
      }
    }
    this._commitMessages(list, extra)
    if (this._isNearBottom) this.scrollToBottom(false)
    this._scheduleSaveCache()
  },

  onWsEvent(msg) {
    // Reconnected / paired — catch up anything missed while offline
    if (msg.type === 'paired') {
      this.loadMessages()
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
      if (evt.data && typeof evt.data.thinking === 'boolean' && !this.data.aborting && !this._aborted) {
        if (evt.data.thinking && !this.data.thinking) {
          thinkingChanged = true
          this.setData({ thinking: true, thinkingSeconds: 0 })
          this.startThinkingTimer()
        } else if (!evt.data.thinking && this.data.thinking) {
          thinkingChanged = true
          this.stopThinkingTimer()
          this.setData({ thinking: false })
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
   * Send a text message (with optional image attachment).
   */
  async onSend() {
    const text = this.data.inputText.trim()
    const selectedImages = this.data.selectedImages || [] // capture before clearing
    if ((!text && selectedImages.length === 0) || this.data.sending) return

    const relay = require('../../utils/relay')
    const localMsgId = `local_${Date.now()}`
    const userMsg = {
      id: localMsgId,
      role: 'user',
      text,
      timeStr: formatTime(Date.now()),
      blocks: [{
        type: 'text',
        text,
        segments: [],
      }],
      attachments: selectedImages.map((img) => ({ type: 'image', previewUrl: img.path })),
    }

    const nextIdx = (this.data.messages || []).length
    this.setData({
      sending: true,
      inputText: '',
      selectedImages: [],
      showActionMenu: false,
      [`messages[${nextIdx}]`]: userMsg,
      thinking: true,
      aborting: false,
      thinkingSeconds: 0,
      lastAgentId: '', // new turn: don't live-expand the previous turn's process
    })
    this._aborted = false
    this.startThinkingTimer()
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
      await relay.sendMessage(this.data.sessionId, sendText, attachments)
      this.setData({ sending: false })
    } catch (err) {
      console.error('[chat] send failed', err)
      this.stopThinkingTimer()
      // Remove optimistic bubble so retrying won't duplicate it
      const cleaned = (this.data.messages || []).filter((m) => m && m.id !== localMsgId)
      this.setData({ sending: false, thinking: false, messages: cleaned })
      this._offerResumeOrRetry(err, sendText, selectedImages)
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
  async _offerResumeOrRetry(err, text, selectedImages) {
    const relay = require('../../utils/relay')
    const timedOut = err && err.message === 'Request timeout'
    let inactive = false
    let persistent = false
    // Only probe session state when the link answered (non-timeout error) —
    // on a dead link this GET would just burn another 20s before the modal.
    if (!timedOut) {
      try {
        const data = await relay.getSessionDetail(this.data.sessionId)
        inactive = !!(data && data.session && !data.session.active)
        persistent = !!providerOf(data && data.session).persistent
      } catch {}
    }
    // Persistent-store agents (GLM) are idle whenever no turn is running and
    // resume is a no-op for them — 继续对话 would hide the real error behind
    // a button that can't fix anything.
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
        ? '网络连接中断，正在自动重连，请稍后重试'
        : persistent
          ? ((err && err.message) || '请重试')
          : '请确认终端已启动该对话（codepocket）',
      confirmText: retry ? '重试' : '启动对话',
      cancelText: '关闭',
      success: (res) => {
        if (!res.confirm) return
        if (retry) {
          // Restore the drafted text + images and send again
          this.setData({ inputText: text, selectedImages: Array.isArray(selectedImages) ? selectedImages : [] })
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
    const filePath = block?.previewFilePath || e.currentTarget.dataset.filePath
    if (!filePath) {
      wx.showToast({ title: '未找到文件路径', icon: 'none' })
      return
    }

    wx.showLoading({ title: '加载文件...' })

    try {
      const relay = require('../../utils/relay')
      const res = await relay.readFile(this.data.sessionId, filePath)
      wx.hideLoading()

      if (!res || !res.success || !res.data || !res.data.content) {
        wx.showToast({ title: (res && res.error) || '文件读取失败', icon: 'none' })
        return
      }

      const { filename, content } = res.data
      const ext = filename.includes('.') ? filename.split('.').pop().toLowerCase() : ''
      const fs = wx.getFileSystemManager()
      const tempPath = `${wx.env.USER_DATA_PATH}/${Date.now()}_${filename}`
      const binary = wx.base64ToArrayBuffer(content)
      fs.writeFileSync(tempPath, binary)

      if (isImageExt(ext)) {
        wx.previewImage({ urls: [tempPath], current: tempPath })
      } else {
        wx.openDocument({
          filePath: tempPath,
          fileType: ext || undefined,
          success: () => {},
          fail: (err) => {
            console.error('[chat] openDocument failed', err)
            wx.showToast({ title: '无法打开文件', icon: 'none' })
          }
        })
      }
    } catch (err) {
      wx.hideLoading()
      console.error('[chat] preview file failed', err)
      wx.showToast({ title: '文件加载失败', icon: 'none' })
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
        .catch(() => wx.showToast({ title: '提交失败', icon: 'none' }))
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

  // ── Thinking timer ──

  startThinkingTimer(resetCounter = true) {
    if (resetCounter || !this._thinkingStartTime) {
      this._thinkingStartTime = Date.now()
    }
    if (this._thinkingTimer) return
    this._thinkingTimer = setInterval(() => {
      const elapsed = Math.floor((Date.now() - this._thinkingStartTime) / 1000)
      this.setData({ thinkingSeconds: elapsed })
    }, 1000)
  },

  stopThinkingTimer() {
    if (this._thinkingTimer) {
      clearInterval(this._thinkingTimer)
      this._thinkingTimer = null
    }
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
        this.stopThinkingTimer()
        this.setData({ aborting: false, thinking: false })
        wx.showToast({ title: '已中断', icon: 'none' })
        await this.loadMessages()
      })
      .catch(() => {
        this.stopThinkingTimer()
        this.setData({ aborting: false, thinking: false })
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

  // ── Phone action handling ──

  onPhoneAction(msg) {
    const { actionId, tool, params } = msg
    // Query tools don't need confirmation
    if (tool === 'phone_todo_list' || tool === 'phone_calendar_query') {
      this.executePhoneAction(actionId, tool, params)
      return
    }
    // Other tools need custom modal to provide user interaction context
    // (wx APIs like addPhoneCalendar/getLocation require tap event context)
    this.setData({
      phoneModal: { visible: true, actionId, tool, params: params || {} },
    })
  },

  onPhoneActionConfirm(e) {
    const { actionId, tool, params } = e.detail
    this.setData({ 'phoneModal.visible': false })
    this.executePhoneAction(actionId, tool, params)
  },

  onPhoneActionCancel(e) {
    const { actionId } = e.detail
    const relay = require('../../utils/relay')
    relay.sendPhoneActionResponse(actionId, false, null, '用户取消了操作')
    this.setData({ phoneModal: { visible: false, actionId: '', tool: '', params: {} } })
  },

  async executePhoneAction(actionId, tool, params) {
    const relay = require('../../utils/relay')
    try {
      let result = null

      if (tool === 'phone_calendar_add') {
        await new Promise((resolve, reject) => {
          wx.addPhoneCalendar({
            title: params.title || '',
            startTime: params.startTime ? new Date(params.startTime).getTime() / 1000 : Date.now() / 1000,
            endTime: params.endTime ? new Date(params.endTime).getTime() / 1000 : undefined,
            description: params.description || '',
            alarmOffset: params.reminderAlarm || 0,
            success: resolve,
            fail: reject,
          })
        })
        result = { success: true, message: '日程已添加' }

      } else if (tool === 'phone_todo_add') {
        const todos = wx.getStorageSync('codepocket_todos') || []
        const todo = {
          id: `todo_${Date.now()}`,
          title: params.title,
          dueDate: params.dueDate || null,
          priority: params.priority || 'medium',
          completed: false,
          createdAt: Date.now(),
        }
        todos.push(todo)
        wx.setStorageSync('codepocket_todos', todos)
        result = { success: true, todoId: todo.id, message: '待办已添加' }

      } else if (tool === 'phone_todo_complete') {
        const todos = wx.getStorageSync('codepocket_todos') || []
        const idx = todos.findIndex((t) => t.id === params.todoId)
        if (idx >= 0) {
          todos[idx].completed = true
          wx.setStorageSync('codepocket_todos', todos)
          result = { success: true, message: '待办已完成' }
        } else {
          result = { success: false, error: '找不到该待办' }
        }

      } else if (tool === 'phone_todo_list') {
        const todos = wx.getStorageSync('codepocket_todos') || []
        const filter = params.filter || 'pending'
        const filtered = filter === 'all' ? todos : todos.filter((t) => filter === 'completed' ? t.completed : !t.completed)
        result = { success: true, todos: filtered }

      } else if (tool === 'phone_notification_send') {
        wx.showToast({ title: params.title, icon: 'none', duration: 3000 })
        result = { success: true, message: '通知已显示' }

      } else if (tool === 'phone_clipboard_write') {
        wx.setClipboardData({ data: params.text || '' })
        result = { success: true, message: '已复制到剪贴板' }

      } else {
        result = { success: false, error: `未知工具: ${tool}` }
      }

      relay.sendPhoneActionResponse(actionId, true, result, null)

    } catch (err) {
      console.error('[phone-action] execute failed:', err)
      relay.sendPhoneActionResponse(actionId, false, null, err.errMsg || err.message || '执行失败')
    }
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
   */
  _applyProcessFlags(messages) {
    const prevOpen = {}
    ;(this.data.messages || []).forEach((m) => {
      if (m && m.id) prevOpen[m.id] = !!m.processOpen
    })

    let lastAgentId = ''
    let run = [] // agent messages of the current turn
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
      if (msg.role === 'user') flushRun()
      else if (msg.role === 'agent') { run.push(msg); lastAgentId = msg.id }
    }
    flushRun()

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
      const liveAll = []
      msg.blocks.forEach((b, i) => {
        b._isProc = i !== lastTextIdx && b.type !== 'permission'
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
            if (snippet) liveAll.push({ kind: 'thinking', text: snippet })
          } else if (b.type === 'text') {
            const snippet = tailSnippet(b.text, 120)
            if (snippet) liveAll.push({ kind: 'text', text: snippet })
          } else if (b.type === 'tool-call') {
            liveAll.push({ kind: 'tool', toolId: b.toolId || '', state: b.state || 'completed', name: b.name || 'Tool', summary: b.paramSummary || '' })
          } else if (b.type === 'tool-group' && Array.isArray(b.tools)) {
            b.tools.forEach((t) => {
              liveAll.push({ kind: 'tool', toolId: t.toolId || '', state: t.state || 'completed', name: t.name || 'Tool', summary: t.paramSummary || '' })
            })
          }
        }
      })
      msg.hasProcess = procCount > 0
      msg.procCount = procCount
      msg.liveItems = liveAll.slice(-3)
      msg.processOpen = !!prevOpen[msg.id]
    }
    this._lastAgentId = lastAgentId
    return messages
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
      let wallpaper = ''
      try {
        const wp = wx.getStorageSync('chat_wallpaper')
        if (wp && wp.type === 'preset') wallpaper = wp.id
      } catch {}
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

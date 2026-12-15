// 缪斯风格预览：不连 relay，数据走真实 parseMessage，交互在本地闭环
// （选项可点、提交后把答案作为用户消息追加、发送后回一段假回复、可返回会话列表）
const { createParser } = require('../../utils/message-parser')

// 信封格式对齐 connector（index.js:120）：外层 role 用 'agent'，data.type 用 'assistant'
//   content: { role: 'agent', content: { type: 'output', data } }
// 返回的是原始信封；塞进 messages 之前要过一遍 parseMessage（见 toParsed）
function agentMsg(id, blocks) {
  return {
    id, role: 'agent', createdAt: Date.now(),
    content: { role: 'agent', content: { type: 'output', data: { type: 'assistant', message: { content: blocks } } } },
  }
}

function userMsg(id, text) {
  return { id, role: 'user', createdAt: Date.now(), content: { role: 'user', content: text } }
}

// 原始信封 → 渲染用的消息对象（wxml 读 item.text / item.blocks）
function toParsed(envelopes) {
  const p = createParser()
  return envelopes.map((m) => p.parseMessage(m)).filter(Boolean)
}

function buildSeed() {
  const raw = [
    userMsg('u1', '帮我看一下 utils/canvas-renderer.js 的 getTheme，加一个 muse 分支，分享导出图的配色要和界面一致'),

    // 思考 + 3 个工具 + 正文 + 代码块
    agentMsg('a1', [
      { type: 'thinking', thinking: '先看 getTheme 现有的分支结构，确认返回值被 layoutAndPaint 的哪些地方消费，再决定是复用 dark 还是独立写。' },
      { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'miniprogram/utils/canvas-renderer.js', offset: 95, limit: 40 } },
      { type: 'tool_use', id: 't2', name: 'Grep', input: { pattern: 'theme\\.(bg|bubble|text)', path: 'miniprogram/utils/canvas-renderer.js' } },
      { type: 'tool_use', id: 't3', name: 'Edit', input: { file_path: 'miniprogram/utils/canvas-renderer.js', old_string: 'return themes[style] || themes.light', new_string: 'return themes[style] || themes.light' } },
      { type: 'tool_result', tool_use_id: 't1', content: 'function getTheme(style) {\n  const themes = {\n    light: {...},\n    dark: {...}\n  }\n  return themes[style] || themes.light\n}' },
      { type: 'tool_result', tool_use_id: 't2', content: 'canvas-renderer.js:120  theme.bg\ncanvas-renderer.js:141  theme.bubble' },
      { type: 'tool_result', tool_use_id: 't3', content: 'ok' },
      { type: 'text', text: '看完了。`getTheme` 只在 `layoutAndPaint` 开头取一次，返回值 downstream 只读 `bg / bubble / text / sub` 四个字段，所以独立写一个 `muse` 分支最干净：\n\n```js\nmuse: {\n  bg: \'#fafafa\',\n  bubble: \'#e9eaec\',\n  userBubble: \'#cbe5fe\',\n  text: \'#111112\',\n  sub: \'#616266\',\n  link: \'#0064d4\',\n},\n```\n\n- 气泡圆角 26rpx 四角等圆，不要留左上小角\n- 代码块在导出图里画成白色圆角块，和界面一致\n- 底色用 `#fafafa`，别用纯白，不然用户气泡的蓝会显得太亮' },
    ]),

    // 审批卡（允许 / 拒绝）
    agentMsg('a2', [
      { type: 'tool_use', id: 't4', name: 'Bash', input: { command: 'node -e "require(\'./miniprogram/utils/canvas-renderer.js\')"' } },
    ]),

    // 提问卡（AskUserQuestion）
    agentMsg('a3', [
      { type: 'text', text: '导出图的宽度现在是固定 750，缪斯风格下要不要跟着手机宽度走？' },
      { type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: { questions: [
        { header: '导出宽度', question: '分享导出图的画布宽度用哪种？', options: [
          { label: '固定 750', description: '和现在一样，所有机型同一张图' },
          { label: '跟随屏幕', description: '按 wx.getSystemInfo 的 windowWidth × pixelRatio' },
          { label: '固定 1170', description: '对齐 iPhone 15 Pro 的 3x 导出' },
        ] },
        { header: '暗色', question: '缪斯风格要不要同时做一套暗色导出？', options: [
          { label: '不做', description: '缪斯壁纸只有浅色，导出图也只出浅色' },
          { label: '做', description: '跟随系统深色模式切配色' },
        ] },
      ] } },
    ]),

    // 产物文件行
    agentMsg('a4', [
      { type: 'tool_use', id: 't5', name: 'Write', input: { file_path: '/tmp/muse-export-preview.png', content: '(binary)' } },
      { type: 'tool_result', tool_use_id: 't5', content: 'saved /tmp/muse-export-preview.png (48.2 KB)' },
      { type: 'text', text: '按固定 750 导了一张，圆角也对齐到 26rpx 等比。点下面的文件可以直接看：' },
    ]),
  ]

  const parsed = toParsed(raw)

  // a2 的 Bash 卡改成「允许 / 拒绝」审批卡（线上由 permission_request 事件生成，
  // 这里手工构造同一结构）
  for (const m of parsed) {
    if (m.id !== 'a2') continue
    for (const b of m.blocks || []) {
      if (b.type === 'tool-call' && b.name === 'Bash') {
        Object.assign(b, {
          type: 'permission', requestId: 'perm-1', kind: 'tool', kindLabel: '权限请求',
          input: b.inputDisplay, questions: [], selectedAnswers: {},
        })
      }
    }
  }

  // a1 的三个连续 tool-call 合并为一个 tool-group
  for (const m of parsed) {
    if (m.id !== 'a1') continue
    const tools = m.blocks.filter((b) => b.type === 'tool-call')
    if (tools.length < 2) continue
    const group = { type: 'tool-group', tools, expanded: true }
    m.blocks = [
      ...m.blocks.filter((b) => b.type === 'thinking'),
      group,
      ...m.blocks.filter((b) => b.type === 'text'),
    ]
  }

  return parsed
}

// 只保留 chat.js keepFile 会做成卡片的扩展名
const CARD_EXTS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'heic',
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'csv']

// 复刻 chat.js 的 _applyProcessFlags：打 _isProc / hasProcess / files 等标记
function applyProcessFlags(messages) {
  for (const msg of messages) {
    if (!msg || !msg.blocks) continue
    let procCount = 0
    const files = []
    const seen = {}
    msg.blocks.forEach((b) => {
      b._isProc = b.type !== 'text' && b.type !== 'permission'
      if (b._isProc) procCount++
      const keep = (t) => {
        const path = t && t.hasPreviewableFile && t.previewFilePath
        if (!path || seen[path] || t.previewSource === 'mention') return
        const ext = (path.split('.').pop() || '').toLowerCase()
        if (CARD_EXTS.indexOf(ext) < 0) return
        seen[path] = true
        files.push({ path, name: path.split('/').pop(), ext: ext.toUpperCase() })
      }
      if (b.type === 'tool-call') keep(b)
      if (b.type === 'tool-group' && Array.isArray(b.tools)) b.tools.forEach(keep)
    })
    msg.hasProcess = procCount > 0
    msg.procCount = procCount
    msg.files = files
    msg.processOpen = !!msg.processOpen
  }
  return messages
}

// 发送后回的假回复（第二段回复带提问卡，方便反复试选项交互）
const FAKE_REPLIES = [
  () => agentMsg('f' + Date.now(), [
    { type: 'text', text: '收到。这条是预览页的本地假回复，不走 relay。\n\n- 你刚才点发送的消息会出现在上面\n- 点「处理中」时右下角会变成中止键\n- 想再看一次提问卡就再发一条' },
  ]),
  () => agentMsg('f' + Date.now(), [
    { type: 'text', text: '再确认一下：预览页要不要保留在正式版里？' },
    { type: 'tool_use', id: 'q' + Date.now(), name: 'AskUserQuestion', input: { questions: [
      { header: '去留', question: '这个静态预览页怎么处理？', options: [
        { label: '删掉', description: '看完效果就行，不进正式包' },
        { label: '保留', description: '藏一个入口，以后换风格还能看' },
      ] },
    ] } },
  ]),
]

Page({
  data: {
    messages: [],
    inputText: '',
    thinking: false,
    yoloMode: false,
    scrollToId: '',
    scrollAnimated: true,
    replyIdx: 0,
    // 玩偶头部（与 chat 页同名字段，便于对照）
    statusBarHeight: 20,
    navBarHeight: 44,
    headerName: '小码酱',
    mascotState: 'idle',
    mascotPanelOpen: false,
    statusText: '已连接',
  },

  _seq: 0,
  _abortTimer: null,

  onLoad() {
    try {
      const win = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync()
      const statusBarHeight = win.statusBarHeight || 20
      const menu = wx.getMenuButtonBoundingClientRect()
      this.setData({
        statusBarHeight,
        navBarHeight: (menu.top - statusBarHeight) * 2 + menu.height,
      })
    } catch {}
    this.setData({ messages: applyProcessFlags(buildSeed()) })
  },

  // ── 玩偶三态 ──
  _syncMascot() {
    const next = this.data.thinking ? 'thinking' : 'idle'
    const text = this.data.thinking ? '思考中…' : '已连接'
    if (next === this.data.mascotState && text === this.data.statusText) return
    this.setData({ mascotState: next, statusText: text })
  },
  onTapMascot() { this.setData({ mascotPanelOpen: true }) },
  onCopyDir() { wx.setClipboardData({ data: '~/CodePocket/miniprogram' }) },
  onCloseMascotPanel() { this.setData({ mascotPanelOpen: false }) },
  onMaskMove() {},
  noop() {},

  // ── 返回：预览直达时栈里没有上一页，用 switchTab 回会话列表 ──
  onBack() {
    wx.switchTab({ url: '/pages/index/index' })
  },

  // ── 去缪斯列表预览 ──
  onGoList() {
    wx.navigateTo({ url: '/pages/muse-preview/sessions' })
  },

  // ── 过程行 / 工具组折叠 ──
  onToggleProcess(e) {
    const mi = parseInt(e.currentTarget.dataset.msgIdx, 10)
    const msg = this.data.messages[mi]
    if (!msg) return
    this.setData({ [`messages[${mi}].processOpen`]: !msg.processOpen })
  },

  onToggleGroup(e) {
    const mi = parseInt(e.currentTarget.dataset.msgIdx, 10)
    const bi = parseInt(e.currentTarget.dataset.blockIdx, 10)
    const block = this.data.messages[mi] && this.data.messages[mi].blocks[bi]
    if (!block) return
    this.setData({ [`messages[${mi}].blocks[${bi}].expanded`]: !block.expanded })
  },

  // ── 提问卡：选项 / 提交（逻辑同 chat.js onSelectOption / onSubmitAnswers 的 SSE 分支） ──
  onSelectOption(e) {
    const { questionIdx, optionLabel, msgIdx, blockIdx } = e.currentTarget.dataset
    const mi = parseInt(msgIdx, 10)
    const bi = parseInt(blockIdx, 10)
    const qi = parseInt(questionIdx, 10)
    const block = this.data.messages[mi] && this.data.messages[mi].blocks[bi]
    if (!block || block.type !== 'permission') return
    const updated = { ...(block.selectedAnswers || {}) }
    updated[qi] = optionLabel
    this.setData({ [`messages[${mi}].blocks[${bi}].selectedAnswers`]: updated })
  },

  onSubmitAnswers(e) {
    const mi = parseInt(e.currentTarget.dataset.msgIdx, 10)
    const bi = parseInt(e.currentTarget.dataset.blockIdx, 10)
    const messages = this.data.messages
    const msg = messages[mi]
    const block = msg && msg.blocks[bi]
    if (!block || block.type !== 'permission') return
    const answers = block.selectedAnswers || {}
    const questions = block.questions || []
    if (questions.some((_, i) => !answers[i])) {
      wx.showToast({ title: '请先选择答案', icon: 'none' })
      return
    }
    // 答案拼成一条用户消息（和 chat.js 一致：单题只发 label，多题带 header）
    const parts = []
    for (let i = 0; i < questions.length; i++) {
      parts.push(questions.length === 1 ? answers[i] : `${questions[i].header || 'Q' + (i + 1)}: ${answers[i]}`)
    }
    const answerText = parts.join('\n')
    const newBlocks = msg.blocks.filter((_, idx) => idx !== bi)
    const newMessages = messages
      .map((m, idx) => (idx === mi ? { ...m, blocks: newBlocks } : m))
      .concat(toParsed([userMsg('u' + (++this._seq), answerText)]))
    this.setData({ messages: applyProcessFlags(newMessages) }, () => this._scrollBottom())
    wx.showToast({ title: '已提交', icon: 'success' })
    this._fakeReply()
  },

  // ── 审批卡：允许 / 拒绝 ──
  onApprove(e) { this._resolvePermission(e, '已允许') },
  onDeny(e) { this._resolvePermission(e, '已拒绝') },

  _resolvePermission(e, toast) {
    const mi = parseInt(e.currentTarget.dataset.msgIdx, 10)
    const bi = parseInt(e.currentTarget.dataset.blockIdx, 10)
    const messages = this.data.messages
    const msg = messages[mi]
    if (!msg || !msg.blocks[bi]) return
    // 线上是隐藏（hidden=true）等服务端确认；预览直接移除
    const newBlocks = msg.blocks.filter((_, idx) => idx !== bi)
    this.setData({
      messages: applyProcessFlags(messages.map((m, idx) => (idx === mi ? { ...m, blocks: newBlocks } : m))),
    })
    wx.showToast({ title: toast, icon: 'none' })
  },

  // ── 输入 / 发送 / 中止 / YOLO / 展开键 ──
  onInput(e) { this.setData({ inputText: e.detail.value }) },

  onSend() {
    const text = (this.data.inputText || '').trim()
    if (!text || this.data.thinking) return
    const messages = this.data.messages.concat(toParsed([userMsg('u' + (++this._seq), text)]))
    this.setData({ messages, inputText: '' }, () => this._scrollBottom())
    this._fakeReply()
  },

  onAbort() {
    if (!this.data.thinking) return
    if (this._abortTimer) { clearTimeout(this._abortTimer); this._abortTimer = null }
    this.setData({ thinking: false })
    this._syncMascot()
    wx.showToast({ title: '已中止', icon: 'none' })
  },

  onToggleYolo() { this.setData({ yoloMode: !this.data.yoloMode }) },

  onExpandTap() { wx.showToast({ title: '预览页不接附件', icon: 'none' }) },

  onPreviewFile() { wx.showToast({ title: '预览页没有真实文件', icon: 'none' }) },

  // ── 假回复：先「处理中」1.2s，再追加一条 agent 消息 ──
  _fakeReply() {
    this.setData({ thinking: true }, () => this._scrollBottom())
    this._syncMascot()
    this._abortTimer = setTimeout(() => {
      this._abortTimer = null
      const make = FAKE_REPLIES[this.data.replyIdx % FAKE_REPLIES.length]
      const [reply] = toParsed([make()])
      this.setData({ thinking: false })
      this._syncMascot()
      if (!reply) return
      this.setData({
        replyIdx: this.data.replyIdx + 1,
        messages: applyProcessFlags(this.data.messages.concat([reply])),
      }, () => this._scrollBottom())
    }, 1200)
  },

  _scrollBottom() {
    this.setData({ scrollAnimated: false, scrollToId: '' }, () => {
      setTimeout(() => this.setData({ scrollAnimated: true, scrollToId: 'mp-bottom' }), 50)
    })
  },
})

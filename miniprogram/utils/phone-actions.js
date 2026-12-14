/**
 * Phone tools (the MCP `phone_*` tools Claude can call) — shared by every page
 * that renders <phone-action-modal>.
 *
 * app.js registers ONE handler with the relay and routes each incoming
 * `phone-action` to the page currently on top (dispatch), so tool calls work
 * from any page. Pages spread `pageHandlers` into their Page options; pages
 * without the modal fall back to a native confirm dialog (handleWithNativeModal).
 */
const relay = require('./relay')

const TOOL_TITLES = {
  phone_calendar_add: '添加日程',
  phone_todo_add: '添加待办',
  phone_todo_complete: '完成待办',
  phone_notification_send: '发送通知',
  phone_clipboard_write: '写入剪贴板',
}

// Events added through phone_calendar_add — the phone can't read the system
// calendar, so phone_calendar_query answers from this cache
const CALENDAR_CACHE_KEY = 'codepocket_calendar_events'
const CALENDAR_CACHE_MAX = 200

// Query tools are answered without a confirmation modal
function needsConfirm(tool) {
  return tool !== 'phone_todo_list' && tool !== 'phone_calendar_query'
}

function formatDateTime(ts) {
  if (!ts) return ''
  const d = new Date(ts)
  if (isNaN(d.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// Short description for the native confirm dialog
function describe(tool, params) {
  const p = params || {}
  switch (tool) {
    case 'phone_calendar_add':
      return [p.title, p.startTime ? formatDateTime(p.startTime) : '', p.description].filter(Boolean).join('\n')
    case 'phone_todo_add':
      return [p.title, p.dueDate ? '截止 ' + formatDateTime(p.dueDate) : ''].filter(Boolean).join('\n')
    case 'phone_todo_complete':
      return `待办 ID：${p.todoId || ''}`
    case 'phone_notification_send':
      return [p.title, p.body].filter(Boolean).join('\n')
    case 'phone_clipboard_write':
      return `将以下内容复制到剪贴板：\n${p.text || ''}`
    default:
      return JSON.stringify(p).slice(0, 300)
  }
}

function rememberCalendarEvent(p) {
  try {
    const events = wx.getStorageSync(CALENDAR_CACHE_KEY) || []
    events.push({
      title: p.title || '',
      startTime: new Date(p.startTime).getTime(),
      endTime: p.endTime ? new Date(p.endTime).getTime() : null,
      description: p.description || '',
    })
    wx.setStorageSync(CALENDAR_CACHE_KEY, events.slice(-CALENDAR_CACHE_MAX))
  } catch {}
}

/** Run a tool and report the outcome back to the connector. */
async function execute(actionId, tool, params) {
  const p = params || {}
  try {
    let result = null

    if (tool === 'phone_calendar_add') {
      // Keep this the first await: wx.addPhoneCalendar only works when called
      // synchronously from the confirm tap's call stack
      await new Promise((resolve, reject) => {
        wx.addPhoneCalendar({
          title: p.title || '',
          startTime: p.startTime ? new Date(p.startTime).getTime() / 1000 : Date.now() / 1000,
          endTime: p.endTime ? new Date(p.endTime).getTime() / 1000 : undefined,
          description: p.description || '',
          // alarmOffset is in SECONDS; the MCP tool's reminderAlarm is in minutes
          alarmOffset: Number(p.reminderAlarm) > 0 ? Number(p.reminderAlarm) * 60 : 0,
          success: resolve,
          fail: reject,
        })
      })
      rememberCalendarEvent(p)
      result = { success: true, message: '日程已添加' }

    } else if (tool === 'phone_todo_add') {
      const todos = wx.getStorageSync('codepocket_todos') || []
      const todo = {
        id: `todo_${Date.now()}`,
        title: p.title,
        dueDate: p.dueDate || null,
        priority: p.priority || 'medium',
        completed: false,
        createdAt: Date.now(),
      }
      todos.push(todo)
      wx.setStorageSync('codepocket_todos', todos)
      result = { success: true, todoId: todo.id, message: '待办已添加' }

    } else if (tool === 'phone_todo_complete') {
      const todos = wx.getStorageSync('codepocket_todos') || []
      const idx = todos.findIndex((t) => t.id === p.todoId)
      if (idx >= 0) {
        todos[idx].completed = true
        wx.setStorageSync('codepocket_todos', todos)
        result = { success: true, message: '待办已完成' }
      } else {
        result = { success: false, error: '找不到该待办' }
      }

    } else if (tool === 'phone_todo_list') {
      const todos = wx.getStorageSync('codepocket_todos') || []
      const filter = p.filter || 'pending'
      const filtered = filter === 'all' ? todos : todos.filter((t) => filter === 'completed' ? t.completed : !t.completed)
      result = { success: true, todos: filtered }

    } else if (tool === 'phone_calendar_query') {
      const events = wx.getStorageSync(CALENDAR_CACHE_KEY) || []
      const from = Number(p.startDate) || 0
      const to = Number(p.endDate) || Number.MAX_SAFE_INTEGER
      const inRange = events.filter((e) => Number.isFinite(e.startTime) && e.startTime >= from && e.startTime <= to)
      result = {
        success: true,
        source: 'codepocket',
        note: '手机端无法读取系统日历，这里只包含通过 CodePocket 添加过的日程',
        events: inRange,
      }

    } else if (tool === 'phone_notification_send') {
      wx.showToast({ title: p.title, icon: 'none', duration: 3000 })
      result = { success: true, message: '通知已显示' }

    } else if (tool === 'phone_clipboard_write') {
      await new Promise((resolve, reject) => {
        wx.setClipboardData({ data: p.text || '', success: resolve, fail: reject })
      })
      result = { success: true, message: '已复制到剪贴板' }

    } else {
      result = { success: false, error: `未知工具: ${tool}` }
    }

    relay.sendPhoneActionResponse(actionId, true, result, null)

  } catch (err) {
    console.error('[phone-action] execute failed:', err)
    relay.sendPhoneActionResponse(actionId, false, null, err.errMsg || err.message || '执行失败')
  }
}

function cancel(actionId) {
  relay.sendPhoneActionResponse(actionId, false, null, '用户取消了操作')
}

// Confirm-requiring actions that arrived while another one's modal was still
// up. They used to overwrite the modal, so the earlier actionId never got a
// response and its caller timed out (parallel phone_* tool calls).
let queuedActions = []

function showPhoneModal(page, msg) {
  page.setData({
    phoneModal: { visible: true, actionId: msg.actionId, tool: msg.tool, params: msg.params || {} },
  })
}

// Page handlers for pages that render <phone-action-modal> (chat, index, settings)
const pageHandlers = {
  onPhoneAction(msg) {
    const { actionId, tool, params } = msg
    // Query tools don't need confirmation
    if (!needsConfirm(tool)) {
      execute(actionId, tool, params)
      return
    }
    // Another action is waiting for the user: keep the arrival order
    if (this.data.phoneModal && this.data.phoneModal.visible) {
      queuedActions.push(msg)
      return
    }
    // Other tools need the custom modal to provide user interaction context
    // (wx APIs like addPhoneCalendar require the tap event context)
    showPhoneModal(this, msg)
  },

  onPhoneActionConfirm(e) {
    const { actionId, tool, params } = e.detail
    this._showNextPhoneAction()
    execute(actionId, tool, params)
  },

  onPhoneActionCancel(e) {
    const { actionId } = e.detail
    cancel(actionId)
    this._showNextPhoneAction()
  },

  // Called after the current modal was answered: show the queued action, if any
  _showNextPhoneAction() {
    const next = queuedActions.shift()
    if (next) showPhoneModal(this, next)
    else this.setData({ phoneModal: { visible: false, actionId: '', tool: '', params: {} } })
  },
}

// Pages without <phone-action-modal> (guide, share-preview, setup): native
// confirm. Everything but a calendar add works from here; that one may be
// rejected by WeChat for lacking a tap context and is reported back as an error.
function handleWithNativeModal(msg) {
  const { actionId, tool, params } = msg
  if (!needsConfirm(tool)) {
    execute(actionId, tool, params)
    return
  }
  wx.showModal({
    title: TOOL_TITLES[tool] || '手机操作',
    content: describe(tool, params),
    confirmText: '确认',
    cancelText: '取消',
    success: (res) => {
      if (res.confirm) execute(actionId, tool, params)
      else cancel(actionId)
    },
    fail: () => cancel(actionId),
  })
}

/** Route an incoming phone-action to the page currently on top. */
function dispatch(msg) {
  const pages = getCurrentPages()
  const top = pages[pages.length - 1]
  if (top && typeof top.onPhoneAction === 'function') {
    top.onPhoneAction(msg)
  } else {
    handleWithNativeModal(msg)
  }
}

module.exports = { pageHandlers, dispatch, execute }

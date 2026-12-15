/**
 * ZCode (GLM desktop app) — read-only session listing from the local
 * tasks-index.sqlite (schema verified against ~/.zcode/v2 on this machine:
 * tasks(task_id, title, task_status, provider, mode, model, workspace_path,
 * created_at, updated_at, archived, deleted, ...)).
 *
 * Read-only by design: sending/approvals stay in the ZCode desktop app (its
 * official remote-control protocol is a separate future work item). The
 * miniprogram gets the sessions with caps.send=false etc. and hides the
 * corresponding controls automatically.
 *
 * Uses node:sqlite (Node 22.5+); on older runtimes listing degrades to empty.
 */
const fs = require('fs')
const path = require('path')
const zcodeStore = require('./zcodeStore')

const ZCODE_DB = path.join(process.env.ZCODE_HOME || path.join(require('os').homedir(), '.zcode'), 'v2', 'tasks-index.sqlite')

const READONLY_CAPS = {
  send: false, stop: false, resume: false, approve: false, question: false,
  attachments: false, permissionMode: false, queue: false, compact: false,
  share: true, spawn: false,
}

let _db = undefined  // undefined = not tried, null = unavailable

function openDb() {
  if (_db !== undefined) return _db
  _db = null
  try {
    if (!fs.statSync(ZCODE_DB).isFile()) return null
    const { DatabaseSync } = require('node:sqlite')
    _db = new DatabaseSync(ZCODE_DB, { readOnly: true })
  } catch { _db = null }
  return _db
}

function listSessions(limit = 60) {
  const db = openDb()
  if (!db) return []
  try {
    const stmt = db.prepare(
      'SELECT task_id, title, task_status, provider, model, workspace_path, created_at, updated_at ' +
      'FROM tasks WHERE deleted = 0 AND archived = 0 AND host_id = \'local\' AND provider = \'glm\' ' +
      'ORDER BY updated_at DESC LIMIT ?')
    // Not task_status: it says how the last turn ended, not whether one is running (zcodeStore.answeringSessions)
    const answering = zcodeStore.answeringSessions()
    return stmt.all(limit).map(row => ({
      id: 'zcode:' + row.task_id,
      active: answering.has(row.task_id),
      thinking: answering.has(row.task_id),
      updatedAt: Number(row.updated_at) || Date.now(),
      pendingRequestsCount: 0,
      metadata: {
        name: row.title || (row.workspace_path ? String(row.workspace_path).split('/').filter(Boolean).pop() : row.task_id),
        path: row.workspace_path || '',
        provider: 'zcode',
        model: row.model || '',
      },
      capabilities: READONLY_CAPS,
    }))
  } catch { return [] }
}

function sessionDetail(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.startsWith('zcode:')) return null
  const rows = listSessions(200)
  const row = rows.find(r => r.id === sessionId)
  if (!row) return { session: null }
  return {
    session: {
      ...row,
      agentState: { requests: {}, controlledByUser: false },
    },
  }
}

function isZcodeSession(sessionId) {
  return typeof sessionId === 'string' && sessionId.startsWith('zcode:')
}

/**
 * No message history bridge yet — instead of a blank page (which reads as
 * broken), surface one explanatory agent message. History sync is future work.
 */
function readMessages(sessionId) {
  const detail = sessionDetail(sessionId)
  const name = detail.session && detail.session.metadata && detail.session.metadata.name
  return {
    messages: [{
      id: 'zcode-readonly-notice',
      createdAt: Date.now(),
      invokedAt: Date.now(),
      status: 'completed',
      content: {
        role: 'agent',
        content: {
          type: 'output',
          data: {
            type: 'assistant',
            message: {
              content: [{
                type: 'text',
                text: `「${name || '该会话'}」来自 ZCode 桌面端，当前为只读展示：\n\n- 历史消息同步开发中，暂无法在此查看\n- 发送消息请回到 ZCode 桌面端操作\n- 会话状态（标题/时间/进行中）会实时更新`,
              }],
            },
          },
        },
      },
    }],
    page: { hasMore: false, nextBeforeSeq: null },
  }
}

module.exports = { isZcodeSession, listSessions, sessionDetail, readMessages, READONLY_CAPS }

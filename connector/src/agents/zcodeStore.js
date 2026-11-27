/**
 * ZCode session store — read-only history from ~/.zcode/cli/db/db.sqlite.
 *
 * Schema (verified): message(id, session_id, data JSON{role,...}, sequence),
 * part(id, message_id, data JSON{type,text,...}, sequence).
 * Part types: text / reasoning / step-start / step-finish.
 *
 * This is the PRIMARY read path: no engine process, no runtime conflicts
 * (works while the desktop app holds the session), instant. The engine
 * (zcodeEngine.js) stays as a fallback.
 */
const fs = require('fs')
const os = require('os')
const path = require('path')

const DB = path.join(os.homedir(), '.zcode', 'cli', 'db', 'db.sqlite')

function available() {
  try { return fs.statSync(DB).isFile() } catch { return false }
}

function openDb() {
  const { DatabaseSync } = require('node:sqlite')
  return new DatabaseSync(DB, { readOnly: true })
}

function isZcodeSession(id) {
  return typeof id === 'string' && id.startsWith('zcode:')
}

function readMessages(sessionId, limit = 100) {
  const raw = String(sessionId).replace(/^zcode:/, '')
  let db
  try {
    db = openDb()
  } catch { return null }

  try {
    const msgs = db.prepare(
      `SELECT id, data FROM message WHERE session_id = ? ORDER BY sequence ${Number.isInteger(limit) && limit > 0 ? 'LIMIT ' + limit : ''}`
    ).all(raw)
    const partStmt = db.prepare(
      'SELECT data FROM part WHERE message_id = ? ORDER BY sequence'
    )
    const out = []
    let seq = 0
    for (const m of msgs) {
      const info = safeJson(m.data) || {}
      // Skip injected environment/system contexts
      const meta = info.metadata || {}
      if (meta.runtimeMessage && meta.runtimeMessage.source === 'environment') continue

      const parts = partStmt.all(m.id).map(p => safeJson(p.data) || {})
      const blocks = []
      for (const p of parts) {
        if (typeof p.text !== 'string' || !p.text.trim()) continue
        if (p.synthetic === true) continue  // system prompts / token counters
        if (p.type === 'reasoning') blocks.push({ type: 'thinking', text: p.text })
        else if (p.type === 'text') blocks.push({ type: 'text', text: p.text })
        // step-start / step-finish carry no display text
      }
      if (!blocks.length) continue
      const at = info.time && info.time.created
      const isUser = info.role === 'user'
      // Hub ground truth (verified): user content = {type:'text', text, attachments}
      const userText = isUser ? blocks.filter(b => b.type === 'text').map(b => b.text).join('\n') : ''
      out.push({
        id: m.id,
        createdAt: at || Date.now(),
        invokedAt: at || null,
        status: 'completed',
        content: {
          role: isUser ? 'user' : 'agent',
          content: isUser
            ? { type: 'text', text: userText, attachments: [] }
            : { type: 'output', data: { type: 'assistant', message: { content: blocks } } },
        },
      })
    }
    return { messages: out, page: { hasMore: false, nextBeforeSeq: null } }
  } catch {
    return null
  } finally {
    try { db.close() } catch {}
  }
}

function safeJson(s) {
  try { return JSON.parse(s) } catch { return null }
}

module.exports = { available, isZcodeSession, readMessages, DB }

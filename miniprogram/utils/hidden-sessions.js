/**
 * Sessions hidden on this phone.
 *
 * An agent whose sessions nothing on the computer deletes (providers.js:
 * `deletable: false`) has no real delete to call, so 「删除」 on the phone only
 * takes the session out of the list here. A record keeps the `updatedAt` that
 * was hidden: a session that is active again, or newer than that, is back in
 * the list by itself — one picked back up on the computer is not lost from the
 * phone. 设置 → 已隐藏的会话 brings them all back.
 */

const STORAGE_KEY = 'hidden_sessions'

function read() {
  try {
    const hidden = wx.getStorageSync(STORAGE_KEY)
    return hidden && typeof hidden === 'object' ? hidden : {}
  } catch { return {} }
}

function write(hidden) {
  try { wx.setStorageSync(STORAGE_KEY, hidden) } catch {}
}

/** How many sessions are hidden on this phone right now. */
function count() {
  return Object.keys(read()).length
}

/**
 * `sessions` (list rows as index.js maps them) without the hidden ones. A
 * hidden session that is active again, or changed since it was hidden, is
 * shown again and drops its record.
 */
function withoutHidden(sessions) {
  const hidden = read()
  if (!Object.keys(hidden).length) return sessions
  let changed = false
  const out = (sessions || []).filter((s) => {
    const record = hidden[s.id]
    if (!record) return true
    const newer = typeof record.updatedAt === 'number' && Number(s.updatedAt) > record.updatedAt
    if (s.active || newer) {
      delete hidden[s.id]
      changed = true
      return true
    }
    return false
  })
  if (changed) write(hidden)
  return out
}

/**
 * Hide `sessions` (list rows as index.js maps them) on this phone. Their
 * cached messages go too; one that comes back reloads them.
 */
function hide(sessions) {
  const hidden = read()
  for (const s of sessions || []) {
    if (!s || !s.id) continue
    // Without a usable updatedAt the session stays hidden until it is active again
    const updatedAt = Number(s.updatedAt)
    hidden[s.id] = { updatedAt: updatedAt > 0 ? updatedAt : null }
    try { wx.removeStorageSync(`msg_cache_${s.id}`) } catch {}
  }
  write(hidden)
}

/** Every hidden session back in the list. */
function clear() {
  try { wx.removeStorageSync(STORAGE_KEY) } catch {}
}

module.exports = { count, withoutHidden, hide, clear }

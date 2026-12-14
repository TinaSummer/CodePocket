/**
 * Local 7-day persistent image cache for sent attachments.
 * Saves chosen images under wx.env.USER_DATA_PATH and maps server path / filename
 * to the local file path so images remain visible after message reloads.
 * Expired entries (> 7 days) are automatically unlinked and pruned.
 */

const STORAGE_KEY = 'cp_image_cache_v1'
const TTL_MS = 7 * 24 * 60 * 60 * 1000 // 7 days

// In-memory mirror avoids async setStorage vs getStorageSync race when saving multiple images
let _memIndex = null

function loadIndex() {
  if (_memIndex) return _memIndex
  try {
    const raw = wx.getStorageSync(STORAGE_KEY)
    _memIndex = raw && typeof raw === 'object' ? raw : {}
  } catch {
    _memIndex = {}
  }
  return _memIndex
}

function saveIndex(index) {
  _memIndex = index
  try {
    wx.setStorage({ key: STORAGE_KEY, data: index })
  } catch {}
}

function localFileExists(filePath) {
  if (!filePath || typeof filePath !== 'string') return false
  // Remote / data / DevTools virtual http://tmp/ URLs are not on wx local FS
  if (/^(https?:\/\/|data:)/.test(filePath)) return true
  try {
    const fs = typeof wx !== 'undefined' && typeof wx.getFileSystemManager === 'function'
      ? wx.getFileSystemManager()
      : null
    if (!fs || typeof fs.accessSync !== 'function') return true
    fs.accessSync(filePath)
    return true
  } catch {
    return false
  }
}

/**
 * Copy a temporary image into wx.env.USER_DATA_PATH and index it under one or more keys.
 * Returns the persistent local path (or falls back to tempFilePath on error).
 */
function saveLocalImage(tempFilePath, keys) {
  return new Promise((resolve) => {
    if (!tempFilePath) return resolve('')
    const keyList = (Array.isArray(keys) ? keys : [keys]).filter(Boolean)
    const userDir = (typeof wx !== 'undefined' && wx.env && wx.env.USER_DATA_PATH) || ''
    if (!userDir || typeof wx.getFileSystemManager !== 'function') {
      return resolve(tempFilePath)
    }

    const extMatch = tempFilePath.match(/\.(png|jpe?g|webp|gif)$/i)
    const ext = extMatch ? extMatch[1].toLowerCase() : 'jpg'
    const destPath = `${userDir}/cp_img_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`
    const fs = wx.getFileSystemManager()

    fs.copyFile({
      srcPath: tempFilePath,
      destPath,
      success: () => {
        const index = loadIndex()
        const entry = { localPath: destPath, savedAt: Date.now() }
        for (const k of keyList) index[k] = entry
        saveIndex(index)
        resolve(destPath)
      },
      fail: () => {
        // Fallback: still index tempFilePath so current session can show it
        const index = loadIndex()
        const entry = { localPath: tempFilePath, savedAt: Date.now() }
        for (const k of keyList) index[k] = entry
        saveIndex(index)
        resolve(tempFilePath)
      },
    })
  })
}

/**
 * Resolve an attachment's local cached path if present and not expired.
 */
function resolveLocalImage(att) {
  if (!att || typeof att !== 'object') return ''
  const index = loadIndex()
  const now = Date.now()
  const candidates = [att.path, att.filename].filter(Boolean)
  for (const key of candidates) {
    const entry = index[key]
    if (entry && entry.localPath && now - (entry.savedAt || 0) < TTL_MS && localFileExists(entry.localPath)) {
      return entry.localPath
    }
  }
  return ''
}

/**
 * Enrich a list of parsed messages' attachments with local cached previewUrls.
 * Drops server-only paths (e.g. /var/folders/...) and expired/missing local files
 * that WeChat cannot render.
 */
function enrichMessagesWithLocalImages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return messages
  const index = loadIndex()
  const now = Date.now()
  const lookup = (att) => {
    if (!att || typeof att !== 'object') return ''
    // A picture from the computer is known by its reference alone: many pictures share a file name
    const keys = att.remoteImage ? [att.path] : [att.path, att.filename]
    for (const key of keys) {
      if (!key) continue
      const entry = index[key]
      if (entry && entry.localPath && now - (entry.savedAt || 0) < TTL_MS && localFileExists(entry.localPath)) {
        return entry.localPath
      }
    }
    return ''
  }

  for (const msg of messages) {
    if (!msg || !Array.isArray(msg.attachments) || msg.attachments.length === 0) continue
    msg.attachments = msg.attachments
      .map((att) => {
        // A file chip shows only name and size — it needs no local copy
        if (att.isImage === false && !att.remoteImage) return att
        const local = lookup(att)
        // A picture fetched from the computer (utils/remote-images) is an image from now on
        if (local) return att.remoteImage ? { ...att, previewUrl: local, isImage: true } : { ...att, previewUrl: local }
        // …and stays a chip until then
        if (att.remoteImage) return att.previewUrl ? { ...att, previewUrl: '', isImage: false } : att
        // Keep existing valid WeChat previewUrl only if remote/data or still present on local FS
        if (att.previewUrl && /^(wxfile:\/\/|http:\/\/|https:\/\/|data:)/.test(att.previewUrl) && localFileExists(att.previewUrl)) {
          return att
        }
        return null
      })
      .filter(Boolean)
  }
  return messages
}

/**
 * Remove expired (> 7 days) cached image files and index entries.
 */
function cleanupExpiredImages() {
  try {
    const index = loadIndex()
    const now = Date.now()
    const fs = typeof wx !== 'undefined' && typeof wx.getFileSystemManager === 'function'
      ? wx.getFileSystemManager()
      : null
    const filesToDelete = new Set()
    const activeFiles = new Set()
    let changed = false

    for (const [key, entry] of Object.entries(index)) {
      if (!entry || !entry.localPath || now - (entry.savedAt || 0) >= TTL_MS) {
        if (entry && entry.localPath) filesToDelete.add(entry.localPath)
        delete index[key]
        changed = true
      } else {
        activeFiles.add(entry.localPath)
      }
    }

    if (changed) saveIndex(index)
    if (fs) {
      for (const filePath of filesToDelete) {
        if (!activeFiles.has(filePath)) {
          fs.unlink({ filePath, fail: () => {} })
        }
      }
    }
  } catch {}
}

module.exports = {
  TTL_MS,
  saveLocalImage,
  resolveLocalImage,
  enrichMessagesWithLocalImages,
  cleanupExpiredImages,
}

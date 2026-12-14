/**
 * Pictures that only exist on the computer: an attachment the server lists as
 * `remote-image` (ZCode and Deva history — sent from this phone before the
 * cache existed, or from another phone).
 *
 * It shows as a file chip until fetch() has pulled the bytes through the /file
 * route and handed them to image-cache; from then on it is a local picture
 * like one this phone sent. One picture at a time: the relay socket also
 * carries the chat itself.
 */
const imageCache = require('./image-cache')

const MAX_PER_LOAD = 8                // one history page never asks for more
const MAX_BYTES = 10 * 1024 * 1024    // the connector's /file route hands out at most this
const RETRY_AFTER_MS = 5 * 60 * 1000  // a picture that failed is not asked for again on every reload
const EXT_OF_MIME = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' }

const waiting = new Map()   // path → job
const failed = new Map()    // path → not before this (ms)
let running = false

/**
 * Queue the pictures of `messages` that have no local copy yet.
 * `onUpdate(path, localPath)` runs for each one that arrived — the page
 * swaps its chip for the picture.
 */
function fetch(messages, sessionId, onUpdate) {
  if (!sessionId || typeof onUpdate !== 'function') return
  let budget = MAX_PER_LOAD
  for (const msg of Array.isArray(messages) ? messages : []) {
    for (const att of (msg && msg.attachments) || []) {
      if (budget <= 0) return drain()
      if (!att || !att.remoteImage || !att.path || att.previewUrl) continue
      if (att.size > MAX_BYTES || waiting.has(att.path) || (failed.get(att.path) || 0) > Date.now()) continue
      waiting.set(att.path, { path: att.path, filename: att.filename, mimeType: att.mimeType, sessionId, onUpdate })
      budget--
    }
  }
  drain()
}

function drain() {
  if (running) return
  running = true
  Promise.resolve().then(async () => {
    try {
      for (let job = firstWaiting(); job; job = firstWaiting()) {
        try {
          const localPath = await pull(job)
          if (localPath) job.onUpdate(job.path, localPath)
        } catch (err) {
          failed.set(job.path, Date.now() + RETRY_AFTER_MS)
          console.warn('[remote-images] could not fetch', job.filename || job.path, err && err.message)
        } finally {
          // Only once it is done: the page asks again on every reload, and a
          // picture must not be downloaded twice because one landed meanwhile
          waiting.delete(job.path)
        }
      }
    } finally {
      running = false
    }
  })
}

function firstWaiting() {
  for (const job of waiting.values()) return job
  return null
}

/** The picture as a file under USER_DATA_PATH, registered with image-cache under its reference. */
async function pull(job) {
  const relay = require('./relay')
  const res = await relay.readFile(job.sessionId, job.path)
  const content = res && res.success && res.data && res.data.content
  if (!content) throw new Error((res && res.error) || '文件是空的')
  const fs = wx.getFileSystemManager()
  const ext = EXT_OF_MIME[String(job.mimeType || '').toLowerCase()] || 'jpg'
  const tempPath = `${wx.env.USER_DATA_PATH}/remote_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`
  fs.writeFileSync(tempPath, wx.base64ToArrayBuffer(content))
  try {
    // Indexed by its reference only: a file name ("shot.jpg") belongs to many pictures
    return await imageCache.saveLocalImage(tempPath, [job.path])
  } finally {
    try { fs.unlinkSync(tempPath) } catch {}
  }
}

module.exports = { fetch, MAX_PER_LOAD, MAX_BYTES, RETRY_AFTER_MS }

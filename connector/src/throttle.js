/**
 * Leading + trailing throttle. The first call fires immediately; calls inside
 * the window are coalesced into ONE deferred call at the window's end, so the
 * last event of a burst always gets through. A plain leading-edge throttle
 * drops it: for state notifications that is exactly the event that matters
 * (turn finished, relay went ready).
 */
function throttleTrailing(fn, intervalMs) {
  let last = null   // timestamp of the last fire; null = never fired
  let timer = null
  return (...args) => {
    const now = Date.now()
    const wait = last === null ? -1 : last + intervalMs - now
    if (wait <= 0) {
      last = now
      fn(...args)
      return
    }
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      last = Date.now()
      fn(...args)
    }, wait)
  }
}

module.exports = { throttleTrailing }

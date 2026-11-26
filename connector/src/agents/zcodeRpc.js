/**
 * ZCode binary RPC serialization — JS port of the upstream Apache-2.0
 * implementation (zai-org/ZCode packages/rpc/src/serialization.ts, v3.18.2).
 *
 * Wire format: [1-byte type tag][VQL length][data]
 *   0=undefined 1=string 2=buffer 4=array 5=object(JSON) 6=int(VQL)
 * Each RPC message = serialize(header) + serialize(body).
 *   Request header:  [RequestType, id, channelName, methodName]
 *   Response header: [ResponseType, id]
 *
 * Verified byte-for-byte against captured ws2 relay frames:
 *   04 04 06 64 06 79 01 0b "zcode-agent" 01 19 "sendConversationCommandV4" 04 01 05 <vql> {json}
 */

const T_UNDEFINED = 0
const T_STRING = 1
const T_BUFFER = 2
const T_ARRAY = 4
const T_OBJECT = 5
const T_INT = 6

const RT = { Promise: 100, PromiseCancel: 101, EventListen: 102, EventDispose: 103 }
const RS = { Initialize: 200, PromiseSuccess: 201, PromiseError: 202, PromiseErrorObj: 203, EventFire: 204, EventError: 205 }

// ── VQL (variable-length quantity, 7-bit groups, little-endian) ──

function readVQL(buf, state) {
  let value = 0
  for (let n = 0; ; n += 7) {
    const b = buf[state.pos++]
    value |= (b & 0x7f) << n
    if (!(b & 0x80)) return value
  }
}

function writeVQL(out, value) {
  if (value === 0) { out.push(0); return }
  while (value !== 0) {
    let byte = value & 0x7f
    value = value >>> 7
    if (value > 0) byte |= 0x80
    out.push(byte)
  }
}

// ── serialize: value → Buffer ──

function serialize(data) {
  const out = []
  ser(out, data)
  return Buffer.from(out)
}

function ser(out, data) {
  if (data === undefined) { out.push(T_UNDEFINED); return }
  if (typeof data === 'string') {
    out.push(T_STRING)
    const b = Buffer.from(data, 'utf8')
    writeVQL(out, b.length)
    append(out, b)
    return
  }
  if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
    out.push(T_BUFFER)
    const b = Buffer.isBuffer(data) ? data : Buffer.from(data)
    writeVQL(out, b.length)
    append(out, b)
    return
  }
  if (Array.isArray(data)) {
    out.push(T_ARRAY)
    writeVQL(out, data.length)
    for (const el of data) ser(out, el)
    return
  }
  if (typeof data === 'number' && (data | 0) === data) {
    out.push(T_INT)
    writeVQL(out, data)
    return
  }
  const b = Buffer.from(JSON.stringify(data), 'utf8')
  out.push(T_OBJECT)
  writeVQL(out, b.length)
  append(out, b)
}

function append(out, buf) {
  for (let i = 0; i < buf.length; i++) out.push(buf[i])
}

// ── deserialize: Buffer → value ──

function deserializeValue(buf, state) {
  const type = buf[state.pos++]
  switch (type) {
    case T_UNDEFINED:
      return undefined
    case T_STRING: {
      const len = readVQL(buf, state)
      const s = buf.slice(state.pos, state.pos + len).toString('utf8')
      state.pos += len
      return s
    }
    case T_BUFFER: {
      const len = readVQL(buf, state)
      const b = buf.slice(state.pos, state.pos + len)
      state.pos += len
      return b
    }
    case T_ARRAY: {
      const len = readVQL(buf, state)
      const arr = []
      for (let i = 0; i < len; i++) arr.push(deserializeValue(buf, state))
      return arr
    }
    case T_OBJECT: {
      const len = readVQL(buf, state)
      const s = buf.slice(state.pos, state.pos + len).toString('utf8')
      state.pos += len
      return JSON.parse(s)
    }
    case T_INT:
      return readVQL(buf, state)
    default:
      throw new Error(`zcodeRpc: unknown type tag ${type} at offset ${state.pos - 1}`)
  }
}

/** Deserialize the first value; returns { value, pos } so callers can continue with the body. */
function deserialize(buf, startPos = 0) {
  const state = { pos: startPos }
  const value = deserializeValue(buf, state)
  return { value, pos: state.pos }
}

// ── RPC message helpers ──

/** Encode a request frame (call or listen). Args wire shape (verified): with arg → [arg]; no arg → []. */
function encodeRequest(type, id, channel, method, arg) {
  return Buffer.concat([
    serialize([type, id, channel, method]),
    serialize(arg !== undefined ? [arg] : []),
  ])
}

/** Encode a cancel/dispose frame. */
function encodeCancel(type, id) {
  return Buffer.concat([
    serialize([type, id]),
    serialize(undefined),
  ])
}

/** Decode a full message (header + optional body) from one rpc-frame payload. */
function decodeMessage(buf) {
  const h = deserialize(buf)
  const header = h.value
  if (!Array.isArray(header)) return { type: -1, header: null, body: undefined }
  let body
  if (h.pos < buf.length) {
    try { body = deserialize(buf, h.pos).value } catch { body = undefined }
  }
  return { type: header[0], header, body }
}

module.exports = {
  RT, RS,
  serialize, deserialize,
  encodeRequest, encodeCancel, decodeMessage,
}

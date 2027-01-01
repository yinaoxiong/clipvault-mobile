const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const BASE64_LOOKUP = new Int16Array(128).fill(-1)
for (let i = 0; i < BASE64_CHARS.length; i++) {
  BASE64_LOOKUP[BASE64_CHARS.charCodeAt(i)] = i
}

export function utf8ToBytes(str: string): Uint8Array {
  return new TextEncoder().encode(str)
}

export function bytesToUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}

export function utf8ByteLength(str: string): number {
  return utf8ToBytes(str).byteLength
}

export function bytesToBase64(bytes: Uint8Array): string {
  let out = ''
  const len = bytes.length
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i]
    const b1 = i + 1 < len ? bytes[i + 1] : 0
    const b2 = i + 2 < len ? bytes[i + 2] : 0
    const triplet = (b0 << 16) | (b1 << 8) | b2
    out += BASE64_CHARS[(triplet >> 18) & 0x3f]
    out += BASE64_CHARS[(triplet >> 12) & 0x3f]
    out += i + 1 < len ? BASE64_CHARS[(triplet >> 6) & 0x3f] : '='
    out += i + 2 < len ? BASE64_CHARS[triplet & 0x3f] : '='
  }
  return out
}

export function base64ToBytes(encoded: string): Uint8Array {
  const cleaned = encoded.replace(/\s+/g, '')
  if (cleaned.length === 0) return new Uint8Array(0)
  if (cleaned.length % 4 !== 0) throw new Error('Invalid base64 length')
  const pad = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0
  const outLen = (cleaned.length * 3) / 4 - pad
  const out = new Uint8Array(outLen)
  let o = 0
  for (let i = 0; i < cleaned.length; i += 4) {
    const c0 = cleaned.charCodeAt(i)
    const c1 = cleaned.charCodeAt(i + 1)
    const c2 = cleaned.charCodeAt(i + 2)
    const c3 = cleaned.charCodeAt(i + 3)
    const v0 = c0 < 128 ? BASE64_LOOKUP[c0] : -1
    const v1 = c1 < 128 ? BASE64_LOOKUP[c1] : -1
    const v2 = c2 === 61 ? 0 : (c2 < 128 ? BASE64_LOOKUP[c2] : -1)
    const v3 = c3 === 61 ? 0 : (c3 < 128 ? BASE64_LOOKUP[c3] : -1)
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) throw new Error('Invalid base64 character')
    const triplet = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3
    if (o < outLen) out[o++] = (triplet >> 16) & 0xff
    if (o < outLen) out[o++] = (triplet >> 8) & 0xff
    if (o < outLen) out[o++] = triplet & 0xff
  }
  return out
}

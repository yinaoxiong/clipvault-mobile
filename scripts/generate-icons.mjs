import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const assetsDir = path.resolve(__dirname, '..', 'assets')
mkdirSync(assetsDir, { recursive: true })

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const tag = Buffer.from(type, 'ascii')
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0)
  return Buffer.concat([len, tag, data, crcBuf])
}

function renderClipVaultIcon(size, transparentBg = false) {
  const raw = Buffer.alloc(size * (1 + size * 4))
  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4)
    raw[rowStart] = 0
    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4
      const nx = x / size
      const ny = y / size
      // Base accent background (#5870ff) or transparent for adaptive foreground
      let r = 0x58, g = 0x70, b = 0xff, a = transparentBg ? 0 : 255
      // Clipboard body white rounded rect
      const inBody = nx >= 0.27 && nx <= 0.73 && ny >= 0.24 && ny <= 0.80
      // Clipboard top clip bar
      const inClip = nx >= 0.38 && nx <= 0.62 && ny >= 0.17 && ny <= 0.28
      // Three subtle accent lines inside clipboard
      const inLine1 = nx >= 0.36 && nx <= 0.64 && ny >= 0.40 && ny <= 0.445
      const inLine2 = nx >= 0.36 && nx <= 0.60 && ny >= 0.52 && ny <= 0.565
      const inLine3 = nx >= 0.36 && nx <= 0.54 && ny >= 0.64 && ny <= 0.685
      if (inBody || inClip) {
        r = 0xff; g = 0xff; b = 0xff; a = 255
      }
      if (inLine1 || inLine2 || inLine3) {
        r = 0x58; g = 0x70; b = 0xff; a = 255
      }
      raw[idx] = r
      raw[idx + 1] = g
      raw[idx + 2] = b
      raw[idx + 3] = a
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

writeFileSync(path.join(assetsDir, 'icon.png'), renderClipVaultIcon(512, false))
writeFileSync(path.join(assetsDir, 'adaptive-icon.png'), renderClipVaultIcon(512, true))
console.log('Generated assets/icon.png and assets/adaptive-icon.png')

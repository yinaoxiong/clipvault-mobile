import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
} from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { gunzipSync, gzipSync } from 'node:zlib'
import { joinRemotePath } from '../../src/core/protocol'
import type { SqlDriver, SqlParam } from '../../src/core/storage'
import type { BlobCache, CryptoProvider } from '../../src/core/types'

const NONCE_BYTES = 12
const TAG_BYTES = 16
const KEY_BYTES = 32
const VERIFIER_TEXT = 'ClipVault encrypted vault v1'
const VERIFIER_AAD = 'clipvault:vault-verifier:v1'

export function nodeEncrypt(key: Uint8Array, plain: Uint8Array, aad: string): Uint8Array {
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES })
  cipher.setAAD(Buffer.from(aad, 'utf8'))
  const ct = Buffer.concat([cipher.update(plain), cipher.final()])
  return new Uint8Array(Buffer.concat([nonce, cipher.getAuthTag(), ct]))
}

export function nodeDecrypt(key: Uint8Array, envelope: Uint8Array, aad: string): Uint8Array {
  const buf = Buffer.from(envelope.buffer, envelope.byteOffset, envelope.byteLength)
  if (buf.length < NONCE_BYTES + TAG_BYTES) throw new Error('Truncated encrypted data')
  const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(0, NONCE_BYTES), {
    authTagLength: TAG_BYTES,
  })
  decipher.setAAD(Buffer.from(aad, 'utf8'))
  decipher.setAuthTag(buf.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES))
  return new Uint8Array(Buffer.concat([decipher.update(buf.subarray(NONCE_BYTES + TAG_BYTES)), decipher.final()]))
}

export function createNodeCryptoProvider(): CryptoProvider {
  return {
    async openVault(passphrase: string, vaultJson: string) {
      const header = JSON.parse(vaultJson) as { version?: number; salt?: string; verifier?: string }
      if (
        header.version !== 1 ||
        typeof header.salt !== 'string' ||
        !/^[A-Za-z0-9+/]{22}==$/.test(header.salt) ||
        typeof header.verifier !== 'string' ||
        header.verifier.length > 128
      ) {
        throw new Error('Invalid encrypted vault header')
      }
      const key = scryptSync(passphrase, Buffer.from(header.salt, 'base64'), KEY_BYTES, {
        N: 16384,
        r: 8,
        p: 1,
      })
      const verified = Buffer.from(
        nodeDecrypt(key, Buffer.from(header.verifier, 'base64'), VERIFIER_AAD),
      ).toString('utf8')
      if (verified !== VERIFIER_TEXT) {
        throw new Error('Vault passphrase is incorrect or the verifier is damaged')
      }
      return { keyBase64: key.toString('base64'), saltBase64: header.salt }
    },
    async decryptRemoteJson(remotePath, keyBase64, envelope, maxBytes) {
      const key = Buffer.from(keyBase64, 'base64')
      const compressed = nodeDecrypt(key, envelope, `clipvault:remote:${remotePath}`)
      const plain = gunzipSync(compressed, { maxOutputLength: maxBytes })
      return plain.toString('utf8')
    },
    async decryptRemoteBytes(remotePath, keyBase64, envelope) {
      const key = Buffer.from(keyBase64, 'base64')
      return nodeDecrypt(key, envelope, `clipvault:remote:${remotePath}`)
    },
    async encryptRemoteJson(remotePath, keyBase64, jsonUtf8) {
      const key = Buffer.from(keyBase64, 'base64')
      const compressed = gzipSync(Buffer.from(jsonUtf8, 'utf8'))
      return nodeEncrypt(key, compressed, `clipvault:remote:${remotePath}`)
    },
    async encryptRemoteBytes(remotePath, keyBase64, plainBytes) {
      const key = Buffer.from(keyBase64, 'base64')
      return nodeEncrypt(key, plainBytes, `clipvault:remote:${remotePath}`)
    },
    async blobRemotePath(prefix, keyBase64, plainHash) {
      if (!/^[0-9a-f]{64}$/.test(plainHash)) throw new Error('Invalid clipboard blob hash')
      const key = Buffer.from(keyBase64, 'base64')
      const hmac = createHmac('sha256', key).update(`clipvault:blob-name:${plainHash}`).digest('hex')
      return joinRemotePath(prefix, `blobs/${hmac.slice(0, 2)}/${hmac}.enc`)
    },
    async sha256Hex(bytes) {
      return createHash('sha256').update(bytes).digest('hex')
    },
  }
}

export function createNodeSqliteDriver(): { driver: SqlDriver; close: () => void } {
  const db = new DatabaseSync(':memory:')
  const driver: SqlDriver = {
    exec(sql: string) {
      db.exec(sql)
    },
    run(sql: string, params: SqlParam[] = []) {
      db.prepare(sql).run(...params)
    },
    get<T extends Record<string, unknown>>(sql: string, params: SqlParam[] = []) {
      return db.prepare(sql).get(...params) as T | undefined
    },
    all<T extends Record<string, unknown>>(sql: string, params: SqlParam[] = []) {
      return db.prepare(sql).all(...params) as T[]
    },
    withTransaction<T>(fn: () => T): T {
      db.exec('BEGIN IMMEDIATE')
      try {
        const res = fn()
        db.exec('COMMIT')
        return res
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    },
  }
  return { driver, close: () => db.close() }
}

export function createMemoryBlobCache(): BlobCache & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return {
    map,
    async read(hash) {
      return map.get(hash) ?? null
    },
    async write(hash, plainUtf8) {
      map.set(hash, plainUtf8)
    },
  }
}

function xmlEsc(v: string) {
  return v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

function etagFor(data: Buffer) {
  return '"' + createHash('sha256').update(data).digest('hex').slice(0, 16) + '"'
}

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  return Buffer.concat(chunks)
}

export async function startMockWebDavServer(username = 'test', password = 'secret') {
  const files = new Map<string, Buffer>()
  const dirs = new Set<string>([''])
  const requests: Array<{ method: string; key: string }> = []
  const expectedAuth = 'Basic ' + Buffer.from(`${username}:${password}`, 'utf8').toString('base64')

  function seedFile(key: string, data: Uint8Array) {
    const parts = key.split('/')
    let dir = ''
    for (let i = 0; i < parts.length - 1; i++) {
      dir = dir ? `${dir}/${parts[i]}` : parts[i]
      dirs.add(dir)
    }
    files.set(key, Buffer.from(data))
  }

  function respond(res: ServerResponse, status: number, body?: string | Buffer) {
    res.writeHead(status)
    res.end(body)
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, 'http://127.0.0.1')
      if (!url.pathname.startsWith('/dav')) {
        respond(res, 404)
        return
      }
      if (req.headers.authorization !== expectedAuth) {
        respond(res, 403)
        return
      }
      const key = decodeURIComponent(url.pathname.slice('/dav'.length)).replace(/^\/|\/$/g, '')
      requests.push({ method: req.method || 'GET', key })

      switch (req.method) {
        case 'MKCOL': {
          const exists = dirs.has(key)
          const parent = key.includes('/') ? key.slice(0, key.lastIndexOf('/')) : ''
          if (!dirs.has(parent)) {
            respond(res, 409)
            return
          }
          dirs.add(key)
          respond(res, exists ? 405 : 201)
          return
        }
        case 'PROPFIND': {
          await readBody(req)
          if (!dirs.has(key)) {
            respond(res, 404)
            return
          }
          const parent = key ? `${key}/` : ''
          const depth = req.headers.depth ?? '0'
          const renderEntry = (name: string, isDir: boolean, data?: Buffer) =>
            `<D:response><D:href>${xmlEsc('/dav/' + name.split('/').map(encodeURIComponent).join('/') + (isDir && name ? '/' : ''))}</D:href>` +
            `<D:propstat><D:prop><D:resourcetype>${isDir ? '<D:collection/>' : ''}</D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>` +
            `<D:propstat><D:prop><D:getcontentlength>${data ? data.length : 0}</D:getcontentlength>` +
            (data ? `<D:getetag>${xmlEsc(etagFor(data))}</D:getetag><D:getlastmodified>Thu, 01 Jan 2026 00:00:00 GMT</D:getlastmodified>` : '') +
            `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
          const immediate = (k: string) => k !== key && k.startsWith(parent) && !k.slice(parent.length).includes('/')
          let entries = renderEntry(key, true)
          if (depth === '1') {
            for (const d of dirs) if (immediate(d)) entries += renderEntry(d, true)
            for (const [f, data] of files) if (immediate(f)) entries += renderEntry(f, false, data)
          }
          respond(res, 207, `<D:multistatus xmlns:D="DAV:">${entries}</D:multistatus>`)
          return
        }
        case 'GET': {
          const data = files.get(key)
          respond(res, data ? 200 : 404, data)
          return
        }
        case 'PUT': {
          const body = await readBody(req)
          if (req.headers['if-none-match'] === '*' && files.has(key)) {
            respond(res, 412)
            return
          }
          const parent = key.includes('/') ? key.slice(0, key.lastIndexOf('/')) : ''
          if (parent && !dirs.has(parent)) {
            respond(res, 409)
            return
          }
          files.set(key, body)
          respond(res, 201)
          return
        }
        case 'DELETE': {
          respond(res, files.delete(key) ? 204 : 404)
          return
        }
        default:
          respond(res, 405)
      }
    } catch {
      respond(res, 500)
    }
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Mock WebDAV failed to bind')
  return {
    endpoint: `http://127.0.0.1:${addr.port}/dav`,
    username,
    password,
    files,
    dirs,
    requests,
    seedFile,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

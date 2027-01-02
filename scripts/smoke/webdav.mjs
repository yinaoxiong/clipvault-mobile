import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, scryptSync } from 'node:crypto'
import http from 'node:http'
import { gunzipSync } from 'node:zlib'

function createVaultForSmoke(passphrase) {
  const salt = randomBytes(16)
  const key = scryptSync(Buffer.from(passphrase, 'utf8'), salt, 32, { N: 16384, r: 8, p: 1 })
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from('clipvault:vault-verifier:v1', 'utf8'))
  const ct = Buffer.concat([cipher.update(Buffer.from('ClipVault encrypted vault v1', 'utf8')), cipher.final()])
  const tag = cipher.getAuthTag()
  const verifier = Buffer.concat([nonce, tag, ct]).toString('base64')
  const headerJson = JSON.stringify({ version: 1, salt: salt.toString('base64'), verifier })
  return { key, headerJson }
}

function decryptEnvelope(remotePath, key, envelope) {
  const nonce = envelope.subarray(0, 12)
  const tag = envelope.subarray(12, 28)
  const ct = envelope.subarray(28)
  const decipher = createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAAD(Buffer.from(`clipvault:remote:${remotePath}`, 'utf8'))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ct), decipher.final()])
}

function decryptRemoteJson(path, key, bytes) {
  return JSON.parse(gunzipSync(decryptEnvelope(path, key, bytes)).toString('utf8'))
}

export function startLoopbackManifestV2WebDav(listenPort, username, password, prefix, passphrase) {
  const { key: vaultKey, headerJson } = createVaultForSmoke(passphrase)
  const expectedAuth = `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`
  const files = new Map()
  const dirs = new Set(['', prefix])
  files.set(`${prefix}/vault.json`, Buffer.from(headerJson, 'utf8'))

  const requestLog = []
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization || ''
    if (auth !== expectedAuth) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="ClipVaultSmoke"' })
      res.end('Unauthorized')
      return
    }
    const rawPath = (req.url || '/').split('?')[0]
    if (!rawPath.startsWith('/dav')) {
      res.writeHead(404)
      res.end('Not found')
      return
    }
    const rel = decodeURIComponent(rawPath.slice('/dav'.length)).replace(/^\/+|\/+$/g, '')
    requestLog.push({ method: req.method, key: rel })

    if (req.method === 'MKCOL') {
      const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
      if (!dirs.has(parent)) {
        res.writeHead(409)
        res.end('Conflict')
        return
      }
      const existed = dirs.has(rel)
      dirs.add(rel)
      res.writeHead(existed ? 405 : 201)
      res.end()
      return
    }

    if (req.method === 'PROPFIND') {
      if (!dirs.has(rel)) {
        res.writeHead(404)
        res.end('Not found')
        return
      }
      const depth = req.headers.depth || '0'
      const parent = rel ? `${rel}/` : ''
      const entries = []
      const pushEntry = (name, isDir, data) => {
        const href = `/dav/${name ? `${name}${isDir ? '/' : ''}` : ''}`
        const etag = data ? `"${createHash('sha256').update(data).digest('hex').slice(0, 16)}"` : ''
        entries.push(
          `<D:response><D:href>${href}</D:href><D:propstat><D:prop>` +
            `<D:resourcetype>${isDir ? '<D:collection/>' : ''}</D:resourcetype>` +
            `<D:getcontentlength>${data ? data.length : 0}</D:getcontentlength>` +
            (etag ? `<D:getetag>${etag}</D:getetag><D:getlastmodified>${new Date().toUTCString()}</D:getlastmodified>` : '') +
            `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
        )
      }
      pushEntry(rel, true, null)
      if (depth === '1') {
        for (const d of dirs) {
          if (d !== rel && d.startsWith(parent) && !d.slice(parent.length).includes('/')) {
            pushEntry(d, true, null)
          }
        }
        for (const [k, data] of files) {
          if (k.startsWith(parent) && !k.slice(parent.length).includes('/')) {
            pushEntry(k, false, data)
          }
        }
      }
      res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' })
      res.end(`<D:multistatus xmlns:D="DAV:">${entries.join('')}</D:multistatus>`)
      return
    }

    if (req.method === 'GET') {
      const data = files.get(rel)
      if (!data) {
        res.writeHead(404)
        res.end('Not found')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.end(data)
      return
    }

    if (req.method === 'DELETE') {
      res.writeHead(files.delete(rel) ? 204 : 404)
      res.end()
      return
    }

    if (req.method === 'PUT') {
      const chunks = []
      let length = 0
      req.on('data', chunk => {
        length += chunk.length
        if (length > 8 * 1024 * 1024) req.destroy()
        else chunks.push(chunk)
      })
      req.on('error', () => res.destroy())
      req.on('end', () => {
        if (req.headers['if-none-match'] === '*' && files.has(rel)) {
          res.writeHead(412)
          res.end('Precondition Failed')
          return
        }
        const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
        if (parent && !dirs.has(parent)) {
          res.writeHead(409)
          res.end('Conflict')
          return
        }
        const bytes = Buffer.concat(chunks)
        if (rel.endsWith('.bin.enc') && bytes.toString('ascii', 0, 4) !== 'CVF1') {
          res.writeHead(400)
          res.end('Expected a CVF1 stream')
          return
        }
        files.set(rel, bytes)
        res.writeHead(201)
        res.end()
      })
      return
    }

    res.writeHead(405)
    res.end()
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(listenPort, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        vaultKey,
        files,
        requestLog,
        close: () => new Promise((done) => server.close(() => done())),
      })
    })
  })
}

export function verifyClipboard({ files, vaultKey }, text) {
  const manifestKey = [...files.keys()].find(k => k.startsWith('clipvault/manifests/') && k.endsWith('.enc'))
  assert.ok(manifestKey)
  const manifest = decryptRemoteJson(manifestKey, vaultKey, files.get(manifestKey))
  assert.equal(manifest.version, 2)
  for (const path of manifest.activeShards) {
    const events = decryptRemoteJson(path, vaultKey, files.get(path))
    const item = events.find(e => e.item?.payload?.content?.text === text)?.item
    if (item) {
      assert.equal(item.payload.type, 'inline')
      assert.ok(item.id && item.contentHash && item.id !== item.contentHash)
      return item.id
    }
  }
  throw new Error('Shared text missing from encrypted manifest')
}

export function verifyTransfer({ files, vaultKey }, namespace, expected, title, prefix = 'clipvault') {
  const root = prefix + '/' + namespace
  const paths = [...files.keys()].filter(p => p.startsWith(root + '/items/') && p.endsWith('.meta.enc'))
  assert.equal(paths.length, 1, 'expected a single encrypted item in ' + namespace)
  const key = hkdfSync('sha256', vaultKey, '', 'clipvault:transfer-meta:v1', 32)
  const meta = JSON.parse(decryptEnvelope(paths[0], key, files.get(paths[0])).toString('utf8'))
  assert.equal(paths[0], root + '/items/' + meta.id + '.meta.enc')
  const expectedHash = Buffer.isBuffer(expected) ? createHash('sha256').update(expected).digest('hex') : expected.sha256
  assert.equal(meta.size, Buffer.isBuffer(expected) ? expected.length : expected.size)
  assert.ok(meta.size > 0)
  assert.equal(meta.sha256, expectedHash)
  assert.equal(meta.asrHint?.title, title)

  const path = root + '/data/' + meta.id + '.bin.enc'
  const wire = files.get(path)
  assert.ok(wire && (!Buffer.isBuffer(expected) || !wire.includes(expected)))
  const header = wire.subarray(0, 32)
  assert.equal(header.toString('ascii', 0, 4), 'CVF1')
  assert.equal(header.readUInt32BE(4), 65536)
  assert.equal(meta.chunkSize, 65536)
  assert.deepEqual(header.subarray(24), Buffer.alloc(8))
  const fileKey = hkdfSync('sha256', vaultKey, header.subarray(8, 24), 'clipvault:transfer-file:v1:' + meta.id, 32)
  const aad = Buffer.concat([header, Buffer.from(':' + path)])
  const contentHash = createHash('sha256')
  let offset = 32
  for (let i = 0, start = 0; start < meta.size; i++, start += meta.chunkSize) {
    const length = Math.min(meta.size - start, meta.chunkSize)
    const nonce = Buffer.alloc(12)
    nonce.writeBigUInt64BE(BigInt(i), 3)
    nonce[11] = Number(start + length === meta.size)
    const dec = createDecipheriv('aes-256-gcm', fileKey, nonce)
    dec.setAAD(aad)
    dec.setAuthTag(wire.subarray(offset + length, offset + length + 16))
    const decoded = Buffer.concat([dec.update(wire.subarray(offset, offset + length)), dec.final()])
    contentHash.update(decoded)
    if (Buffer.isBuffer(expected)) assert.ok(decoded.equals(expected.subarray(start, start + length)), 'CVF1 content mismatch')
    offset += length + 16
  }
  assert.equal(offset, wire.length)
  assert.equal(contentHash.digest('hex'), expectedHash)
  console.log('[smoke] verified metadata and all CVF1 chunks:', path, meta.sha256)
}

import { expect, it } from 'vitest'
// @ts-expect-error Node-only smoke fixture, not loaded by the app.
import { startLoopbackManifestV2WebDav, verifyTransfer } from '../../scripts/smoke/webdav.mjs'

it('streams to loopback WebDAV and handles conditional writes, DELETE and missing data', async () => {
  const dav = await startLoopbackManifestV2WebDav(0, 'user', 'test', 'clipvault', 'phrase')
  try {
    const url = 'http://127.0.0.1:' + dav.port + '/dav/clipvault/check.bin.enc'
    const headers = { Authorization: 'Basic ' + Buffer.from('user:test').toString('base64') }
    expect((await fetch(url)).status).toBe(401)
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('CV'))
        controller.enqueue(Buffer.from('F1payload'))
        controller.close()
      },
    })
    const init = { headers, method: 'PUT', body, duplex: 'half' }
    expect((await fetch(url, init)).status).toBe(201)
    expect((await fetch(url, { method: 'PUT', headers: { ...headers, 'If-None-Match': '*' }, body: 'CVF1new' })).status).toBe(412)
    expect(await (await fetch(url, { headers })).text()).toBe('CVF1payload')
    expect((await fetch(url, { method: 'DELETE', headers })).status).toBe(204)
    expect((await fetch(url, { headers })).status).toBe(404)
  } finally {
    await dav.close()
  }
})
it('authenticates existing desktop metadata and CVF1 bytes for both upload targets', async () => {
  const { readFileSync } = await import('node:fs')
  const { scryptSync } = await import('node:crypto')
  const manifest = JSON.parse(readFileSync('fixtures/transfer-v1/manifest.json', 'utf8'))
  const read = (path: string) => readFileSync('fixtures/transfer-v1/remote/' + path)
  const header = JSON.parse(read(manifest.vaultKeyPath).toString())
  const vaultKey = scryptSync(manifest.passphrase, Buffer.from(header.salt, 'base64'), 32)
  for (const file of manifest.cases) {
    if (!file.size) continue
    const files = new Map([[file.metaKey, read(file.metaKey)], [file.dataKey, read(file.dataKey)]])
    verifyTransfer({ files, vaultKey }, file.namespace, file, file.asrHint?.title, manifest.prefix)
  }
})

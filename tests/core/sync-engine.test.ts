import { createHash, randomBytes, scryptSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { MobileClipboardStore } from '../../src/core/storage'
import { MobileSyncEngine } from '../../src/core/sync-engine'
import type { StorageEvent, StoredClip } from '../../src/core/types'
import { WebDavRemoteStore } from '../../src/core/webdav'
import {
  createMemoryBlobCache,
  createNodeCryptoProvider,
  createNodeSqliteDriver,
  nodeEncrypt,
  startMockWebDavServer,
} from '../helpers/node-adapters'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..', '..')
const goldenDir = path.join(repoRoot, 'fixtures', 'golden-v2')

interface GoldenExpected {
  passphrase: string
  prefix: string
  desktopDeviceId: string
  derivedKeyHex: string
  manifestPath: string
  snapshotPath: string
  coveredShards: string[]
  activeShards: string[]
  expectedVisibleItemIds: string[]
  expectedDeletedItemIds: string[]
  expectedSkippedSensitiveIds: string[]
  expectedShortText: string
  expectedLongText: string
  expectedImageDataUrl: string
  expectedIncrementalText: string
  files: Record<string, { file: string; size: number; sha256: string }>
}

function loadGolden(): GoldenExpected {
  return JSON.parse(readFileSync(path.join(goldenDir, 'expected.json'), 'utf8')) as GoldenExpected
}

describe('WebDavRemoteStore security and XML parsing', () => {
  it('enforces HTTPS for authenticated non-loopback endpoints and rejects colons in username', () => {
    expect(
      () => new WebDavRemoteStore({ type: 'webdav', endpoint: 'http://webdav.example.com/dav', username: 'u', password: 'p' }),
    ).toThrow(/HTTPS/)
    expect(
      () => new WebDavRemoteStore({ type: 'webdav', endpoint: 'https://webdav.example.com/dav', username: 'a:b', password: 'p' }),
    ).toThrow(/冒号/)
    expect(
      () => new WebDavRemoteStore({ type: 'webdav', endpoint: 'http://127.0.0.1:8080/dav', username: 'u', password: 'p' }),
    ).not.toThrow()
    expect(
      () => new WebDavRemoteStore({ type: 'webdav', endpoint: 'https://webdav.example.com/dav', username: 'u', password: 'p' }),
    ).not.toThrow()
  })
})

describe('MobileSyncEngine + MobileClipboardStore (Golden Vectors, ETag, 404 fallback, LWW, SQLite)', () => {
  it('pulls Golden Vectors, skips historical sensitive upsert/delete, lazy-loads blobs, hits ETag O(1), and stays strictly read-only on remote', async () => {
    const golden = loadGolden()
    const dav = await startMockWebDavServer()
    const { driver, close: closeDb } = createNodeSqliteDriver()
    try {
      for (const [remoteKey, info] of Object.entries(golden.files)) {
        dav.seedFile(remoteKey, readFileSync(path.join(goldenDir, info.file)))
      }

      const store = new MobileClipboardStore(driver)
      const remote = new WebDavRemoteStore({
        type: 'webdav',
        endpoint: dav.endpoint,
        username: dav.username,
        password: dav.password,
      })
      const crypto = createNodeCryptoProvider()
      const blobCache = createMemoryBlobCache()
      const engine = new MobileSyncEngine({
        store,
        remote,
        crypto,
        blobCache,
        config: {
          endpoint: dav.endpoint,
          prefix: golden.prefix,
          username: dav.username,
          password: dav.password,
          passphrase: golden.passphrase,
        },
        now: () => 1767200000000,
      })

      const res1 = await engine.pull()
      expect(res1.changed).toBe(true)
      expect(res1.fetchedPeers).toBe(1)
      expect(res1.skippedPeers).toBe(0)

      // Strictly read-only remote during pull (zero PUT/DELETE/MKCOL!)
      expect(dav.requests.some((r) => r.method === 'DELETE' || r.method === 'PUT' || r.method === 'MKCOL')).toBe(false)
      // Lazy blob guarantee: pull() must NOT download blobs/ eagerly
      expect(dav.requests.some((r) => r.key.includes('/blobs/'))).toBe(false)

      // Check SQLite items: all 5 visible items present, deleted + historical sensitive skipped!
      const all = store.queryItems({ filter: 'all', limit: 50 })
      expect(all.total).toBe(golden.expectedVisibleItemIds.length)
      const idSet = new Set(all.items.map((x) => x.id))
      for (const id of golden.expectedVisibleItemIds) expect(idSet.has(id)).toBe(true)
      for (const id of golden.expectedDeletedItemIds) expect(idSet.has(id)).toBe(false)
      for (const id of golden.expectedSkippedSensitiveIds) expect(idSet.has(id)).toBe(false)

      // Search & Filter tests (including SQL LIKE wildcard escaping)
      expect(store.queryItems({ filter: 'fav' }).total).toBe(1)
      expect(store.queryItems({ filter: 'image' }).total).toBe(1)
      expect(store.queryItems({ filter: 'text' }).total).toBe(3)
      expect(store.queryItems({ keyword: 'expo.dev' }).total).toBe(1)
      expect(store.queryItems({ keyword: '100%' }).total).toBe(0)

      // Lazy fetch long text blob & PNG image blob
      const longItem = all.items.find((x) => x.kind === 'text' && x.payload.type === 'blob')!
      const longContent = await engine.fetchItemContent(longItem.id)
      expect(longContent).toEqual({ kind: 'text', text: golden.expectedLongText })

      const imgItem = all.items.find((x) => x.kind === 'image')!
      const imgContent = await engine.fetchItemContent(imgItem.id)
      expect(imgContent).toEqual({ kind: 'image', dataUrl: golden.expectedImageDataUrl })
      expect(blobCache.map.size).toBe(2)

      // Second fetch hits local cache with ZERO remote GETs
      const reqCountBeforeCacheHit = dav.requests.length
      expect(await engine.fetchItemContent(imgItem.id)).toEqual({
        kind: 'image',
        dataUrl: golden.expectedImageDataUrl,
      })
      expect(dav.requests.length).toBe(reqCountBeforeCacheHit)

      // Second pull hits ETag O(1) skip -> 0 manifests/snapshots/shards downloaded
      const reqStart2 = dav.requests.length
      const res2 = await engine.pull()
      expect(res2.changed).toBe(false)
      expect(res2.fetchedPeers).toBe(0)
      expect(res2.skippedPeers).toBe(1)
      const pull2Gets = dav.requests.slice(reqStart2).filter((r) => r.method === 'GET')
      // Only vault.json check; zero manifest/snapshot/shard downloads
      expect(pull2Gets.every((r) => r.key.endsWith('/vault.json'))).toBe(true)
    } finally {
      closeDb()
      await dav.close()
    }
  })

  it('falls back to snapshot when an incremental coveredShard returns 404, and resets cursors on vault salt rotation', async () => {
    const dav = await startMockWebDavServer()
    const { driver, close: closeDb } = createNodeSqliteDriver()
    try {
      const crypto = createNodeCryptoProvider()
      const passphrase = 'test-passphrase-fallback'
      const prefix = 'clipvault'
      const salt1 = randomBytes(16)
      const key1 = scryptSync(passphrase, salt1, 32, { N: 16384, r: 8, p: 1 })
      const key1B64 = key1.toString('base64')
      const makeHeader = (salt: Buffer, key: Buffer) =>
        JSON.stringify({
          version: 1,
          salt: salt.toString('base64'),
          verifier: Buffer.from(
            nodeEncrypt(key, Buffer.from('ClipVault encrypted vault v1'), 'clipvault:vault-verifier:v1'),
          ).toString('base64'),
        })
      dav.seedFile(`${prefix}/vault.json`, Buffer.from(makeHeader(salt1, key1)))

      const makeClip = (text: string, seq: number, at: number): StoredClip => {
        const content = { kind: 'text' as const, text }
        const id = createHash('sha256').update(JSON.stringify(content)).digest('hex')
        return {
          id,
          kind: 'text',
          revision: { at, deviceId: 'peer-a', seq },
          payload: { type: 'inline', content },
          createdAt: at,
          updatedAt: at,
          byteSize: Buffer.byteLength(text),
          pinned: false,
          favorite: false,
          preview: text,
          tags: [],
          sensitive: false,
        }
      }

      // Wave 1: snapshot 1 with item 1
      const item1 = makeClip('Item 1', 1, 1000)
      const snap1Path = `${prefix}/snapshots/peer-a/1000-1.enc`
      const manifestPath = `${prefix}/manifests/peer-a.enc`
      dav.seedFile(
        snap1Path,
        await crypto.encryptRemoteJson!(
          snap1Path,
          key1B64,
          JSON.stringify({ version: 1, events: [{ type: 'upsert', item: item1 }], covered: [] }),
        ),
      )
      dav.seedFile(
        manifestPath,
        await crypto.encryptRemoteJson!(
          manifestPath,
          key1B64,
          JSON.stringify({
            version: 2,
            deviceId: 'peer-a',
            snapshot: { path: snap1Path, createdAt: 1000 },
            activeShards: [],
            updatedAt: 1000,
          }),
        ),
      )

      const store = new MobileClipboardStore(driver)
      const remote = new WebDavRemoteStore({
        type: 'webdav',
        endpoint: dav.endpoint,
        username: dav.username,
        password: dav.password,
      })
      const engine = new MobileSyncEngine({
        store,
        remote,
        crypto,
        blobCache: createMemoryBlobCache(),
        config: {
          endpoint: dav.endpoint,
          prefix,
          username: dav.username,
          password: dav.password,
          passphrase,
        },
      })

      await engine.pull()
      expect(store.countAll()).toBe(1)

      // Wave 2: peer publishes snapshot 2 referencing a coveredShard that was ALREADY deleted (404)
      const item2 = makeClip('Item 2 recovered from fallback snapshot', 2, 2000)
      const missingCovered = `${prefix}/events/peer-a/1500-2.enc`
      const snap2Path = `${prefix}/snapshots/peer-a/2000-2.enc`
      dav.seedFile(
        snap2Path,
        await crypto.encryptRemoteJson!(
          snap2Path,
          key1B64,
          JSON.stringify({
            version: 1,
            events: [
              { type: 'upsert', item: item1 },
              { type: 'upsert', item: item2 },
            ],
            covered: [missingCovered],
          }),
        ),
      )
      dav.seedFile(
        manifestPath,
        await crypto.encryptRemoteJson!(
          manifestPath,
          key1B64,
          JSON.stringify({
            version: 2,
            deviceId: 'peer-a',
            snapshot: { path: snap2Path, createdAt: 2000 },
            activeShards: [],
            coveredShards: [{ path: missingCovered, coveredAt: 2000, coveredSeq: 2 }],
            gcCoveredThroughSeq: 1,
            updatedAt: 2000,
          }),
        ),
      )

      const resFallback = await engine.pull()
      expect(resFallback.fallbackSnapshots).toBe(1)
      expect(store.getItem(item2.id)?.preview).toBe('Item 2 recovered from fallback snapshot')

      // Wave 3: remote vault.json salt rotates -> cached key invalidated & cursors reset cleanly
      const salt2 = randomBytes(16)
      const key2 = scryptSync(passphrase, salt2, 32, { N: 16384, r: 8, p: 1 })
      const key2B64 = key2.toString('base64')
      const item3 = makeClip('Item 3 after salt rotation', 3, 3000)
      const shard3Path = `${prefix}/events/peer-a/3000-3.enc`
      dav.files.clear()
      dav.seedFile(`${prefix}/vault.json`, Buffer.from(makeHeader(salt2, key2)))
      dav.seedFile(
        shard3Path,
        await crypto.encryptRemoteJson!(shard3Path, key2B64, JSON.stringify([{ type: 'upsert', item: item3 }])),
      )
      dav.seedFile(
        manifestPath,
        await crypto.encryptRemoteJson!(
          manifestPath,
          key2B64,
          JSON.stringify({ version: 2, deviceId: 'peer-a', activeShards: [shard3Path], updatedAt: 3000 }),
        ),
      )

      const resSalt = await engine.pull()
      expect(resSalt.changed).toBe(true)
      expect(store.getItem(item3.id)?.preview).toBe('Item 3 after salt rotation')
    } finally {
      closeDb()
      await dav.close()
    }
  })

  it('applies LWW revision merge (delete wins on tie) and drains native outbox items', () => {
    const { driver, close: closeDb } = createNodeSqliteDriver()
    try {
      const store = new MobileClipboardStore(driver)
      const content = { kind: 'text' as const, text: 'conflict test' }
      const id = createHash('sha256').update(JSON.stringify(content)).digest('hex')
      const baseClip: StoredClip = {
        id,
        kind: 'text',
        revision: { at: 5000, deviceId: 'dev-a', seq: 1 },
        payload: { type: 'inline', content },
        createdAt: 5000,
        updatedAt: 5000,
        byteSize: 13,
        pinned: false,
        favorite: false,
        preview: 'conflict test',
        tags: [],
        sensitive: false,
      }
      const events: StorageEvent[] = [
        { type: 'upsert', item: baseClip },
        // Same exact revision -> delete wins!
        { type: 'delete', id, revision: { at: 5000, deviceId: 'dev-a', seq: 1 } },
      ]
      expect(store.applyRemoteEvents(events)).toBe(true)
      expect(store.getItem(id)).toBeUndefined()

      // Older upsert cannot resurrect tombstone
      expect(
        store.applyRemoteEvents([
          { type: 'upsert', item: { ...baseClip, revision: { at: 4999, deviceId: 'dev-a', seq: 1 }, updatedAt: 4999, createdAt: 4999 } },
        ]),
      ).toBe(false)
      expect(store.getItem(id)).toBeUndefined()

      // Newer outbox clip supersedes tombstone
      expect(
        store.applyOutboxClips([
          { ...baseClip, revision: { at: 6000, deviceId: 'android-1', seq: 2 }, updatedAt: 6000, sourceApp: 'Android 快捷磁贴' },
        ]),
      ).toBe(true)
      expect(store.getItem(id)?.sourceApp).toBe('Android 快捷磁贴')
    } finally {
      closeDb()
    }
  })
})

import { createCipheriv, randomBytes, scryptSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { MobileClipboardStore } from '../../src/core/storage'
import { MobileSyncEngine } from '../../src/core/sync-engine'
import type { MobileSyncConfig, RemoteObject, RemoteStore, StorageEvent, StoredClip, SyncStatus } from '../../src/core/types'
import {
  DetailLoadCoordinator,
  HistorySessionController,
  type HistoryControllerEngine,
} from '../../src/ui/history-controller'
import { createMemoryBlobCache, createNodeCryptoProvider, createNodeSqliteDriver } from '../helpers/node-adapters'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..', '..')
const goldenDir = path.join(repoRoot, 'fixtures', 'golden-v2')

function createTestVaultHeaderJson(passphrase: string): string {
  const salt = randomBytes(16)
  const key = scryptSync(Buffer.from(passphrase, 'utf8'), salt, 32, { N: 16384, r: 8, p: 1 })
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from('clipvault:vault-verifier:v1', 'utf8'))
  const ct = Buffer.concat([cipher.update(Buffer.from('ClipVault encrypted vault v1', 'utf8')), cipher.final()])
  const tag = cipher.getAuthTag()
  const verifier = Buffer.concat([nonce, tag, ct]).toString('base64')
  return JSON.stringify({ version: 1, salt: salt.toString('base64'), verifier })
}

function makeClip(idx: number, opts: { favorite?: boolean; pinned?: boolean; kind?: 'text' | 'image' } = {}): StoredClip {
  const id = idx.toString(16).padStart(64, '0')
  const at = 1_767_200_000_000 + idx * 1000
  const text = opts.favorite ? `FAV item #${idx}` : `Ordinary item #${idx}`
  return {
    id,
    kind: opts.kind ?? 'text',
    createdAt: at,
    updatedAt: at,
    pinned: Boolean(opts.pinned),
    favorite: Boolean(opts.favorite),
    tags: opts.favorite ? ['starred'] : [],
    sensitive: false,
    preview: text,
    byteSize: text.length,
    revision: { at, deviceId: 'desktop-test', seq: idx },
    payload: { type: 'inline', content: { kind: 'text', text } },
  }
}

function seedStore(store: MobileClipboardStore, count: number, favIndices: number[]) {
  const favSet = new Set(favIndices)
  const events: StorageEvent[] = []
  for (let i = 1; i <= count; i++) {
    events.push({ type: 'upsert', item: makeClip(i, { favorite: favSet.has(i) }) })
  }
  store.applyRemoteEvents(events)
}

describe('HistorySessionController (B06/Neon B1 startup isolation + B07 pagination)', () => {
  it('never re-runs init/config/pull on search or filter changes and keeps active filter when offline pull fails', async () => {
    const { driver, close } = createNodeSqliteDriver()
    const store = new MobileClipboardStore(driver)
    try {
      seedStore(store, 201, [42])

    let resolveConfig!: (v: { deviceId: string; config: MobileSyncConfig | null }) => void
    const loadDeviceAndConfig = vi.fn(
      () => new Promise<{ deviceId: string; config: MobileSyncConfig | null }>((r) => { resolveConfig = r }),
    )
    let rejectPull!: (err: Error) => void
    const pullFn = vi.fn(() => new Promise<{ changed: boolean }>((_r, rej) => { rejectPull = rej }))
    const drainFn = vi.fn(async () => false)
    const createEngine = vi.fn((): HistoryControllerEngine => ({
      drainLocalOutbox: drainFn,
      pull: pullFn,
    }))

    const ctrl = new HistorySessionController({
      queryItems: (q) => store.queryItems(q),
      countAll: () => store.countAll(),
      loadDeviceAndConfig,
      createEngine,
      onStateChange: () => undefined,
      pageSize: 100,
    })

    const initPromise = ctrl.initializeOnce()
    // User switches to 'fav' BEFORE async config load finishes (or while offline)
    ctrl.setQuery('', 'fav')
    expect(ctrl.getState().totalCount).toBe(1)
    expect(ctrl.getState().items).toHaveLength(1)
    expect(ctrl.getState().items[0].preview).toBe('FAV item #42')

    // Async config load resolves -> builds engine ONCE, drains outbox, refreshes preserving 'fav'
    resolveConfig({
      deviceId: 'android-1',
      config: {
        endpoint: 'https://dav.example.com/dav',
        prefix: 'clipvault',
        username: 'u',
        password: 'p',
        passphrase: 'secret',
      },
    })
    await initPromise
    // Offline pull fails asynchronously
    rejectPull(new Error('Network offline'))
    await Promise.resolve()
    await Promise.resolve()

    // Active filter MUST remain 'fav' (NOT reset to all 201!)
    expect(ctrl.getState().filter).toBe('fav')
    expect(ctrl.getState().totalCount).toBe(1)
    expect(ctrl.getState().items).toHaveLength(1)
    expect(ctrl.getState().items[0].preview).toBe('FAV item #42')

    // Rapid typing, clearing, and filter switching MUST NEVER re-call loadDeviceAndConfig, createEngine, or pull
    ctrl.setQuery('FAV', 'fav')
    ctrl.setQuery('item #199', 'all')
    ctrl.setQuery('', 'all')
    ctrl.setQuery('FAV', 'fav')

    expect(loadDeviceAndConfig).toHaveBeenCalledTimes(1)
    expect(createEngine).toHaveBeenCalledTimes(1)
    expect(pullFn).toHaveBeenCalledTimes(1)
    expect(ctrl.getState().items).toHaveLength(1)
    expect(ctrl.getState().items[0].preview).toBe('FAV item #42')

      ctrl.dispose()
    } finally {
      close()
    }
  })

  it('paginates through 200, 201, and 520 items across all and fav filters without duplicates', () => {
    for (const total of [200, 201, 520]) {
      const { driver, close } = createNodeSqliteDriver()
      const store = new MobileClipboardStore(driver)
      try {
        const favIds = Array.from({ length: Math.min(205, total) }, (_, i) => i + 1)
      seedStore(store, total, favIds)

      const ctrl = new HistorySessionController({
        queryItems: (q) => store.queryItems(q),
        countAll: () => store.countAll(),
        loadDeviceAndConfig: async () => ({ deviceId: 'dev', config: null }),
        createEngine: () => null,
        onStateChange: () => undefined,
        pageSize: 100,
      })

      ctrl.setQuery('', 'all')
      expect(ctrl.getState().totalCount).toBe(total)
      expect(ctrl.getState().items).toHaveLength(100)
      expect(ctrl.getState().hasMore).toBe(true)

      while (ctrl.getState().hasMore) {
        const progressed = ctrl.loadMore()
        expect(progressed).toBe(true)
      }
      const allIds = ctrl.getState().items.map((it) => it.id)
      expect(allIds).toHaveLength(total)
      expect(new Set(allIds).size).toBe(total)
      // Oldest item (#1) must be reachable at the tail
      expect(ctrl.getState().items[total - 1].preview).toContain('#1')

      // Switching to 'fav' resets pagination cleanly and reaches all favorite items
      ctrl.setQuery('', 'fav')
      expect(ctrl.getState().totalCount).toBe(favIds.length)
      while (ctrl.getState().hasMore) ctrl.loadMore()
      expect(ctrl.getState().items).toHaveLength(favIds.length)
      expect(new Set(ctrl.getState().items.map((it) => it.id)).size).toBe(favIds.length)

        ctrl.dispose()
      } finally {
        close()
      }
    }
  })

  it('discards stale engine pull results after config is updated', async () => {
    const { driver, close } = createNodeSqliteDriver()
    const store = new MobileClipboardStore(driver)
    try {
      seedStore(store, 5, [1])

    let resolveOldPull!: (v: { changed: boolean }) => void
    let resolveNewPull!: (v: { changed: boolean }) => void
    const engines: HistoryControllerEngine[] = [
      { drainLocalOutbox: async () => false, pull: () => new Promise((r) => { resolveOldPull = r }) },
      { drainLocalOutbox: async () => false, pull: () => new Promise((r) => { resolveNewPull = r }) },
    ]
    let engineIdx = 0
    const onStateChange = vi.fn()

    const ctrl = new HistorySessionController({
      queryItems: (q) => store.queryItems(q),
      countAll: () => store.countAll(),
      loadDeviceAndConfig: async () => ({
        deviceId: 'dev',
        config: { endpoint: 'https://a.example/dav', prefix: 'a', username: 'u', password: 'p', passphrase: 's' },
      }),
      createEngine: () => engines[engineIdx++] ?? null,
      onStateChange,
    })

    await ctrl.initializeOnce()
    ctrl.applySavedConfig({ endpoint: 'https://b.example/dav', prefix: 'b', username: 'u', password: 'p', passphrase: 's' })

    const callsBeforeOld = onStateChange.mock.calls.length
    resolveOldPull({ changed: true })
    await Promise.resolve()
    await Promise.resolve()
    expect(onStateChange.mock.calls.length).toBe(callsBeforeOld)

    resolveNewPull({ changed: true })
    await Promise.resolve()
    await Promise.resolve()
    expect(onStateChange.mock.calls.length).toBe(callsBeforeOld + 1)

      ctrl.dispose()
    } finally {
      close()
    }
  })

  it('prevents a disposed real MobileSyncEngine from writing stale records, cursors, meta, or status into shared SQLite after switching prefix (B06)', async () => {
    const expected = JSON.parse(readFileSync(path.join(goldenDir, 'expected.json'), 'utf8')) as {
      passphrase: string
      prefix: string
      manifestPath: string
      snapshotPath: string
      files: Record<string, { file: string }>
    }

    const prefixAFiles = new Map<string, Uint8Array>()
    for (const [remoteKey, info] of Object.entries(expected.files)) {
      prefixAFiles.set(remoteKey, readFileSync(path.join(goldenDir, info.file)))
    }

    const prefixB = 'prefixB'
    const prefixBPassphrase = 'prefix-b-passphrase'
    const prefixBFiles = new Map<string, Uint8Array>([
      [`${prefixB}/vault.json`, Buffer.from(createTestVaultHeaderJson(prefixBPassphrase), 'utf8')],
    ])

    let releaseDelayedSnapshot!: () => void
    let failDelayedSnapshot!: (err: Error) => void
    let delayedSnapshotMode: 'resolve' | 'reject' = 'resolve'
    let snapshotGate!: Promise<void>
    const resetGate = () => {
      snapshotGate = new Promise<void>((res, rej) => {
        releaseDelayedSnapshot = res
        failDelayedSnapshot = rej
      })
    }

    const makeDelayedRemote = (files: Map<string, Uint8Array>, delayKey?: string): RemoteStore => ({
      async list(prefixDir: string): Promise<RemoteObject[]> {
        const clean = prefixDir.replace(/\/+$/, '') + '/'
        const out: RemoteObject[] = []
        for (const [k, data] of files) {
          if (k.startsWith(clean) && !k.slice(clean.length).includes('/')) {
            out.push({ key: k, size: data.byteLength, etag: `"${k.length}"`, lastModified: new Date().toISOString() })
          }
        }
        return out
      },
      async get(key: string): Promise<Uint8Array | null> {
        if (delayKey && key === delayKey) {
          await snapshotGate
          if (delayedSnapshotMode === 'reject') throw new Error('Delayed prefix A failure')
        }
        return files.get(key) ?? null
      },
      async put() {},
      async putIfAbsent() { return true },
      async ensureDir() {},
      async testConnection() {},
    })

    for (const mode of ['resolve', 'reject'] as const) {
      delayedSnapshotMode = mode
      resetGate()
      const { driver, close } = createNodeSqliteDriver()
      const store = new MobileClipboardStore(driver)
      const statusEvents: Array<{ prefix: string; status: SyncStatus }> = []
      const crypto = createNodeCryptoProvider()
      const blobCache = createMemoryBlobCache()
      let clockA = 1_767_300_000_000
      let clockB = 1_767_400_000_000

      try {
        const cfgA: MobileSyncConfig = {
          endpoint: 'https://dav.example.com/dav',
          prefix: expected.prefix,
          username: 'user1',
          password: 'pw1',
          passphrase: expected.passphrase,
        }
        const cfgB: MobileSyncConfig = {
          endpoint: 'https://dav.example.com/dav',
          prefix: prefixB,
          username: 'user1',
          password: 'pw1',
          passphrase: prefixBPassphrase,
        }

        let createdEngineA!: MobileSyncEngine
        let createdEngineB!: MobileSyncEngine

        const ctrl = new HistorySessionController({
          queryItems: (q) => store.queryItems(q),
          countAll: () => store.countAll(),
          loadDeviceAndConfig: async () => ({ deviceId: 'android-b06', config: cfgA }),
          createEngine: (cfg) => {
            if (!cfg) return null
            const isA = cfg.prefix === expected.prefix
            const eng = new MobileSyncEngine({
              store,
              remote: isA ? makeDelayedRemote(prefixAFiles, expected.snapshotPath) : makeDelayedRemote(prefixBFiles),
              crypto,
              blobCache,
              config: cfg,
              now: () => (isA ? (clockA += 1000) : (clockB += 1000)),
              onStatus: (status) => statusEvents.push({ prefix: cfg.prefix, status }),
            })
            if (isA) createdEngineA = eng
            else createdEngineB = eng
            return eng
          },
          onStateChange: () => undefined,
        })

        // 1. Start engine A pull (pauses inside snapshot download)
        await ctrl.initializeOnce()
        expect(createdEngineA.isDisposed()).toBe(false)
        await new Promise((r) => setTimeout(r, 40))

        // 2. Switch config to empty prefix B -> disposes engine A immediately and pulls B cleanly
        ctrl.applySavedConfig(cfgB)
        expect(createdEngineA.isDisposed()).toBe(true)
        await createdEngineB.pull()

        const expectedTargetB = `https://dav.example.com/dav|${prefixB}|user1`
        const syncedAtAfterB = store.getMeta('last_synced_at')
        expect(store.countAll()).toBe(0)
        expect(store.listPeerCursors().size).toBe(0)
        expect(store.getMeta('target_key')).toBe(expectedTargetB)
        expect(syncedAtAfterB).toBeTruthy()
        const statusCountAfterB = statusEvents.length

        // 3. Release engine A's delayed snapshot (resolve OR reject) -> MUST NOT touch store or emit status!
        if (mode === 'resolve') releaseDelayedSnapshot()
        else failDelayedSnapshot(new Error('Delayed prefix A failure'))
        await new Promise((r) => setTimeout(r, 60))

        expect(store.countAll()).toBe(0)
        expect(store.listPeerCursors().size).toBe(0)
        expect(store.getMeta('target_key')).toBe(expectedTargetB)
        expect(store.getMeta('last_synced_at')).toBe(syncedAtAfterB)
        expect(statusEvents.slice(statusCountAfterB).filter((e) => e.prefix === expected.prefix)).toHaveLength(0)

        // 4. Subsequent pull on B still sees 0 records
        await createdEngineB.pull()
        expect(store.countAll()).toBe(0)

        ctrl.dispose()
        expect(createdEngineB.isDisposed()).toBe(true)
      } finally {
        close()
      }
    }
  })
})

describe('DetailLoadCoordinator (B08 stale retry race guard)', () => {
  it('blocks late-resolving and late-rejecting retries from item A after switching to item B', async () => {
    const coord = new DetailLoadCoordinator()
    let displayedItem = 'itemA'
    let displayedContent: string | null = null
    let displayedError: string | null = null

    let resolveRetryA!: (v: string) => void
    let rejectRetryA2!: (e: Error) => void

    // 1. Item A triggers retry (in-flight)
    const tokenA = coord.begin('itemA')
    const retryAPromise = new Promise<string>((r) => { resolveRetryA = r }).then((val) => {
      if (!coord.isCurrent(tokenA)) return
      displayedContent = val
    })

    // 2. User closes A and opens item B before A's retry settles
    displayedItem = 'itemB'
    displayedContent = null
    displayedError = null
    const tokenB = coord.begin('itemB')
    if (coord.isCurrent(tokenB)) {
      displayedContent = 'CONTENT_OF_B'
    }

    // 3. Stale retry for item A resolves late -> MUST NOT overwrite B!
    resolveRetryA('STALE_CONTENT_OF_A')
    await retryAPromise
    expect(displayedItem).toBe('itemB')
    expect(displayedContent).toBe('CONTENT_OF_B')
    expect(displayedError).toBeNull()

    // 4. Stale retry for item A rejects late -> MUST NOT set error banner on B!
    const tokenA2 = coord.begin('itemA')
    const tokenB2 = coord.begin('itemB')
    const retryA2Promise = new Promise<string>((_r, rej) => { rejectRetryA2 = rej }).catch((err: Error) => {
      if (!coord.isCurrent(tokenA2)) return
      displayedError = err.message
    })
    rejectRetryA2(new Error('Stale A failure'))
    await retryA2Promise
    expect(coord.isCurrent(tokenB2)).toBe(true)
    expect(displayedContent).toBe('CONTENT_OF_B')
    expect(displayedError).toBeNull()
  })
})

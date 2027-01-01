import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { loadDesktopModules, resolveDesktopRepoDir } from '../../scripts/load-desktop-modules.mjs'
import { MobileClipboardStore } from '../../src/core/storage'
import { MobileSyncEngine } from '../../src/core/sync-engine'
import { WebDavRemoteStore } from '../../src/core/webdav'
import {
  createMemoryBlobCache,
  createNodeCryptoProvider,
  createNodeSqliteDriver,
  startMockWebDavServer,
} from '../helpers/node-adapters'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..', '..')
const kotlinInteropDir = path.resolve(
  process.env.KOTLIN_INTEROP_OUT ||
    path.join(repoRoot, 'modules', 'clipvault-native', 'android', 'build', 'kotlin-interop-out'),
)

const SAMPLE_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8DwH4iZgJQRAAoBA/2M4N8AAAAASUVORK5CYII='

describe('Cross-repo interoperability with read-only desktop utools-clipvault (HEAD 9085b01)', () => {
  it('desktop real SyncEngine pulls mobile TS outbound Manifest v2 + shards + blobs cleanly', async () => {
    // Fail-fast if UTOOLS_CLIPVAULT_DIR is missing or not at HEAD 9085b01
    const desktopDir = resolveDesktopRepoDir()
    const desktop = await loadDesktopModules(desktopDir)
    const { ClipboardStore } = desktop.storage
    const { SyncEngine } = desktop.sync
    const { createVault } = desktop.crypto
    const { mockRemote } = desktop.mock

    const remote = await mockRemote('webdav')
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'clipvault-interop-ts-'))
    try {
      const passphrase = 'clipvault-ts-interop-passphrase-2026'
      const prefix = 'clipvault'
      const mobileDevice = 'android-ts-interop'
      const { header, key } = createVault(passphrase)
      const keyB64 = key.toString('base64')
      const crypto = createNodeCryptoProvider()

      const mobileRemote = new WebDavRemoteStore({
        type: 'webdav',
        endpoint: remote.config.endpoint,
        username: remote.config.username,
        password: remote.config.password,
      })
      const verifiedDirs = new Set<string>()
      await mobileRemote.ensureDir(prefix, verifiedDirs)
      await mobileRemote.put(`${prefix}/vault.json`, Buffer.from(JSON.stringify(header)))

      const inlineText = 'https://docs.expo.dev/ — Mobile TS interop'
      const inlineContent = { kind: 'text' as const, text: inlineText }
      const inlineContentHash = createHash('sha256').update(JSON.stringify(inlineContent)).digest('hex')
      const inlineId = randomBytes(32).toString('hex')

      const imgContent = { kind: 'image' as const, dataUrl: SAMPLE_PNG_DATA_URL }
      const imgPlain = Buffer.from(JSON.stringify(imgContent), 'utf8')
      const imgContentHash = createHash('sha256').update(imgPlain).digest('hex')
      const imgId = randomBytes(32).toString('hex')
      const imgBlobPath = await crypto.blobRemotePath(prefix, keyB64, imgContentHash)
      await mobileRemote.ensureDir(imgBlobPath.slice(0, imgBlobPath.lastIndexOf('/')), verifiedDirs)
      await mobileRemote.putIfAbsent(imgBlobPath, await crypto.encryptRemoteBytes!(imgBlobPath, keyB64, imgPlain))

      const eventsDir = `${prefix}/events/${mobileDevice}`
      await mobileRemote.ensureDir(eventsDir, verifiedDirs)
      const shard1 = `${eventsDir}/1767210001000-1.enc`
      const shard2 = `${eventsDir}/1767210002000-2.enc`
      await mobileRemote.put(
        shard1,
        await crypto.encryptRemoteJson!(
          shard1,
          keyB64,
          JSON.stringify([
            {
              type: 'upsert',
              item: {
                id: inlineId,
                contentHash: inlineContentHash,
                kind: 'text',
                revision: { at: 1767210001000, deviceId: mobileDevice, seq: 1 },
                payload: { type: 'inline', content: inlineContent },
                createdAt: 1767210001000,
                updatedAt: 1767210001000,
                byteSize: Buffer.byteLength(inlineText),
                pinned: false,
                favorite: false,
                preview: inlineText,
                tags: [],
                sensitive: false,
                sourceApp: 'Android',
              },
            },
          ]),
        ),
      )
      await mobileRemote.put(
        shard2,
        await crypto.encryptRemoteJson!(
          shard2,
          keyB64,
          JSON.stringify([
            {
              type: 'upsert',
              item: {
                id: imgId,
                contentHash: imgContentHash,
                kind: 'image',
                revision: { at: 1767210002000, deviceId: mobileDevice, seq: 2 },
                payload: { type: 'blob', hash: imgContentHash, encrypted: false },
                createdAt: 1767210002000,
                updatedAt: 1767210002000,
                byteSize: 70,
                pinned: false,
                favorite: false,
                preview: 'Image',
                tags: [],
                sensitive: false,
                sourceApp: 'Android',
              },
            },
          ]),
        ),
      )

      await mobileRemote.ensureDir(`${prefix}/manifests`, verifiedDirs)
      const manifestPath = `${prefix}/manifests/${mobileDevice}.enc`
      await mobileRemote.put(
        manifestPath,
        await crypto.encryptRemoteJson!(
          manifestPath,
          keyB64,
          JSON.stringify({
            version: 2,
            deviceId: mobileDevice,
            activeShards: [shard1, shard2],
            updatedAt: 1767210002000,
          }),
        ),
      )

      // Pull into REAL desktop ClipboardStore + SyncEngine
      const store = new ClipboardStore({
        dataDir: tmpDir,
        deviceId: 'desktop-receiver-ts',
        localKey: randomBytes(32),
      })
      const engine = new SyncEngine({
        store,
        config: {
          enabled: true,
          remote: remote.config,
          prefix,
          imageLimitBytes: 10 * 1024 * 1024,
          passphrase,
        },
      })
      const status = await engine.syncNow()
      expect(status.state).toBe('idle')
      await engine.fetchItem(imgId)

      expect(store.get(inlineId)?.content).toEqual(inlineContent)
      expect(store.get(imgId)?.content).toEqual(imgContent)

      await engine.stop()
      store.close()
    } finally {
      await remote.close()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('desktop real SyncEngine decrypts Kotlin NativeSender ciphertexts AND preserves existing desktop favorite/pinned/tags/remark on resend (B01)', async () => {
    const desktopDir = resolveDesktopRepoDir()
    const expectedPath = path.join(kotlinInteropDir, 'expected.json')
    if (!existsSync(expectedPath)) {
      throw new Error(
        `Missing Kotlin interop fixture at ${expectedPath}. Run ./gradlew :clipvault-native:testReleaseUnitTest first!`,
      )
    }

    const expected = JSON.parse(readFileSync(expectedPath, 'utf8')) as {
      passphrase: string
      prefix: string
      mobileDeviceId: string
      derivedKeyHex: string
      expectedInlineText: string
      expectedLargeText: string
      expectedImageDataUrl: string
      expectedConcurrentTexts: string[]
      expectedShardCount: number
      files: Record<string, { file: string; size: number; sha256: string }>
    }

    const desktop = await loadDesktopModules(desktopDir)
    const { ClipboardStore } = desktop.storage
    const { SyncEngine } = desktop.sync
    const { mockRemote } = desktop.mock

    const remote = await mockRemote('webdav')
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'clipvault-interop-kotlin-'))
    const davForMobile = await startMockWebDavServer()
    const { driver, close: closeMobileDb } = createNodeSqliteDriver()

    try {
      const uploader = new WebDavRemoteStore({
        type: 'webdav',
        endpoint: remote.config.endpoint,
        username: remote.config.username,
        password: remote.config.password,
      })
      const verifiedDirs = new Set<string>()
      for (const [remoteKey, info] of Object.entries(expected.files)) {
        const rawBytes = readFileSync(path.join(kotlinInteropDir, info.file))
        const dir = remoteKey.includes('/') ? remoteKey.slice(0, remoteKey.lastIndexOf('/')) : ''
        if (dir) await uploader.ensureDir(dir, verifiedDirs)
        await uploader.put(remoteKey, rawBytes)
        davForMobile.seedFile(remoteKey, rawBytes)
      }

      // 1. Seed REAL desktop ClipboardStore with EXISTING favorited/pinned/tagged/remarked text + image
      //    matching the EXACT same content that Kotlin NativeSender re-sent with a newer timestamp (B01!)
      let desktopNow = 1_767_100_000_000
      const store = new ClipboardStore({
        dataDir: tmpDir,
        deviceId: 'desktop-receiver-kotlin',
        localKey: randomBytes(32),
        now: () => (desktopNow += 1000),
      })
      const origTextId = store.capture({ kind: 'text', text: expected.expectedInlineText }, false, 'MacBrowser')!
      store.update(origTextId, {
        favorite: true,
        pinned: true,
        tags: ['expo', '文档'],
        remark: '参考链接',
      })
      const origTextCreatedAt = store.get(origTextId)!.createdAt

      const origImgId = store.capture({ kind: 'image', dataUrl: expected.expectedImageDataUrl }, false, 'Preview')!
      store.update(origImgId, {
        favorite: true,
        pinned: true,
        tags: ['截图'],
        remark: '重要图片',
      })
      const origImgCreatedAt = store.get(origImgId)!.createdAt

      // Pull Kotlin NativeSender's newer re-sent ciphertexts into real desktop SyncEngine
      const engine = new SyncEngine({
        store,
        config: {
          enabled: true,
          remote: remote.config,
          prefix: expected.prefix,
          imageLimitBytes: 10 * 1024 * 1024,
          passphrase: expected.passphrase,
        },
      })

      const status = await engine.syncNow()
      expect(status.state).toBe('idle')

      // Assert B01: Desktop's original favorited/pinned/tagged/remarked records MUST remain 100% intact!
      const preservedText = store.get(origTextId)
      expect(preservedText).toBeTruthy()
      expect(preservedText!.favorite).toBe(true)
      expect(preservedText!.pinned).toBe(true)
      expect(preservedText!.tags).toEqual(['expo', '文档'])
      expect(preservedText!.remark).toBe('参考链接')
      expect(preservedText!.createdAt).toBe(origTextCreatedAt)

      const preservedImg = store.get(origImgId)
      expect(preservedImg).toBeTruthy()
      expect(preservedImg!.favorite).toBe(true)
      expect(preservedImg!.pinned).toBe(true)
      expect(preservedImg!.tags).toEqual(['截图'])
      expect(preservedImg!.remark).toBe('重要图片')
      expect(preservedImg!.createdAt).toBe(origImgCreatedAt)

      // Assert ALL 7 Kotlin-sent records exist alongside the 2 preserved desktop records (total = 9)
      const page = store.search({ limit: 50 })
      expect(page.total).toBe(expected.expectedShardCount + 2)

      const allMobileItems = page.items.filter((it: { id: string }) => it.id !== origTextId && it.id !== origImgId)
      expect(allMobileItems).toHaveLength(expected.expectedShardCount)

      const largeContentHash = createHash('sha256')
        .update(JSON.stringify({ kind: 'text', text: expected.expectedLargeText }))
        .digest('hex')
      const imgContentHash = createHash('sha256')
        .update(JSON.stringify({ kind: 'image', dataUrl: expected.expectedImageDataUrl }))
        .digest('hex')

      // Fetch blob items from desktop SyncEngine and verify every Kotlin payload byte-for-byte
      const mobileTexts = new Set<string>()
      let foundMobileImage = false
      for (const item of allMobileItems) {
        if (item.kind === 'image' || item.preview.startsWith('[Kotlin-1]')) {
          await engine.fetchItem(item.id)
        }
        const detail = store.get(item.id)
        expect(detail).toBeTruthy()
        if (detail!.content.kind === 'text') {
          mobileTexts.add(detail!.content.text)
        } else if (detail!.content.kind === 'image') {
          expect(detail!.content.dataUrl).toBe(expected.expectedImageDataUrl)
          expect(item.id).not.toBe(imgContentHash)
          foundMobileImage = true
        }
      }
      expect(mobileTexts.has(expected.expectedInlineText)).toBe(true)
      expect(mobileTexts.has(expected.expectedLargeText)).toBe(true)
      for (const ct of expected.expectedConcurrentTexts) {
        expect(mobileTexts.has(ct)).toBe(true)
      }
      expect(foundMobileImage).toBe(true)

      await engine.stop()
      store.close()

      // 2. Also verify Mobile TS Pull engine decrypts Kotlin's exact ciphertexts cleanly
      const mobileStore = new MobileClipboardStore(driver)
      const mobileEngine = new MobileSyncEngine({
        store: mobileStore,
        remote: new WebDavRemoteStore({
          type: 'webdav',
          endpoint: davForMobile.endpoint,
          username: davForMobile.username,
          password: davForMobile.password,
        }),
        crypto: createNodeCryptoProvider(),
        blobCache: createMemoryBlobCache(),
        config: {
          endpoint: davForMobile.endpoint,
          prefix: expected.prefix,
          username: davForMobile.username,
          password: davForMobile.password,
          passphrase: expected.passphrase,
        },
      })
      await mobileEngine.pull()
      expect(mobileStore.countAll()).toBe(expected.expectedShardCount)
      const mobileAll = mobileStore.queryItems({ limit: 50 }).items
      const mobileLarge = mobileAll.find((it) => it.payload.type === 'blob' && it.payload.hash === largeContentHash)
      const mobileImg = mobileAll.find((it) => it.payload.type === 'blob' && it.payload.hash === imgContentHash)
      expect(mobileLarge).toBeTruthy()
      expect(mobileImg).toBeTruthy()
      expect(mobileLarge!.id).not.toBe(largeContentHash)
      expect(mobileImg!.id).not.toBe(imgContentHash)
      expect(await mobileEngine.fetchItemContent(mobileLarge!.id)).toEqual({
        kind: 'text',
        text: expected.expectedLargeText,
      })
      expect(await mobileEngine.fetchItemContent(mobileImg!.id)).toEqual({
        kind: 'image',
        dataUrl: expected.expectedImageDataUrl,
      })
    } finally {
      closeMobileDb()
      await davForMobile.close()
      await remote.close()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

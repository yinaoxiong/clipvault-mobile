import { createHash, createHmac, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { EXPECTED_DESKTOP_COMMIT, loadDesktopModules, resolveDesktopRepoDir } from './load-desktop-modules.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const outDir = path.join(repoRoot, 'fixtures', 'golden-v2')

const PASSPHRASE = 'clipvault-golden-test-passphrase-2026'
const PREFIX = 'clipvault'
const DESKTOP_DEVICE = 'desktop-golden-mac'
const FIXED_BASE_TIME = 1767150000000

// Valid 2x2 RGBA PNG (real magic header + IHDR + IDAT + IEND)
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8DwH4iZgJQRAAoBA/2M4N8AAAAASUVORK5CYII='
const SAMPLE_PNG_DATA_URL = `data:image/png;base64,${SAMPLE_PNG_BASE64}`

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function writeOut(relPath, content) {
  const abs = path.join(outDir, relPath)
  mkdirSync(path.dirname(abs), { recursive: true })
  writeFileSync(abs, content)
}

async function main() {
  const desktopDir = resolveDesktopRepoDir()
  const desktop = await loadDesktopModules(desktopDir)
  const { createVault, encrypt, decrypt, openVault } = desktop.crypto
  const { ClipboardStore } = desktop.storage
  const { SyncEngine } = desktop.sync
  const { mockRemote } = desktop.mock

  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })

  const remote = await mockRemote('webdav')
  const tmpDataDir = mkdtempSync(path.join(os.tmpdir(), 'clipvault-golden-desktop-'))
  let tick = FIXED_BASE_TIME
  const clock = () => (tick += 1000)

  try {
    const localKey = randomBytes(32)
    const store = new ClipboardStore({
      dataDir: tmpDataDir,
      deviceId: DESKTOP_DEVICE,
      localKey,
      now: clock,
      settings: { sensitiveMode: 'encrypt', maxItems: 5000, maxAgeDays: 0 },
    })

    // 1. Short inline text with URL slashes (tests slash preservation in JSON serialization!)
    const shortText = 'https://docs.expo.dev/modules/overview/ — ClipVault / Manifest v2 样卷'
    const idShort = store.capture({ kind: 'text', text: shortText }, false, 'Google Chrome')
    store.update(idShort, { favorite: true, pinned: true, tags: ['expo', '文档'], remark: '参考链接' })

    // 2. Large text (> 4096 bytes -> stored as un-gzipped encrypted blob)
    const longText = Array.from({ length: 120 }, (_, i) =>
      `[Line ${String(i + 1).padStart(3, '0')}] ClipVault golden long text / path/to/file_${i}.ts`,
    ).join('\n')
    const idLong = store.capture({ kind: 'text', text: longText }, false, 'VS Code')

    // 3. Valid PNG image (stored as un-gzipped encrypted blob)
    const idImage = store.capture({ kind: 'image', dataUrl: SAMPLE_PNG_DATA_URL }, false, 'Preview')

    // 4. File-list item (inline metadata)
    const idFiles = store.capture(
      {
        kind: 'files',
        files: [
          { path: '/Users/demo/Downloads/clipvault-v1.4.1.upxs', name: 'clipvault-v1.4.1.upxs', isDirectory: false },
          { path: '/Users/demo/Downloads/SHA256SUMS.txt', name: 'SHA256SUMS.txt', isDirectory: false },
        ],
      },
      false,
      'Finder',
    )

    // 5. Text item that will be deleted in an incremental active shard after the snapshot
    const idToDelete = store.capture({ kind: 'text', text: 'Temporary text to be deleted via LWW tombstone' }, false, 'Terminal')

    // Initial sync -> creates vault.json, first shard, snapshot, and Manifest v2
    const syncConfig = {
      enabled: true,
      remote: remote.config,
      prefix: PREFIX,
      imageLimitBytes: 10 * 1024 * 1024,
      passphrase: PASSPHRASE,
    }
    const engine = new SyncEngine({
      store,
      config: syncConfig,
      now: clock,
    })

    const s1 = await engine.syncNow()
    if (s1.state !== 'idle') throw new Error(`Initial desktop sync failed: ${JSON.stringify(s1)}`)

    // Second wave -> incremental active shard (1 new item + 1 delete tombstone)
    const idIncremental = store.capture(
      { kind: 'text', text: 'Incremental shard text after snapshot: git status --short' },
      false,
      'iTerm2',
    )
    store.delete(idToDelete)

    const s2 = await engine.syncNow()
    if (s2.state !== 'idle') throw new Error(`Incremental desktop sync failed: ${JSON.stringify(s2)}`)
    await engine.stop()
    store.close()

    // Open vault key using desktop's real openVault to inject 2 historical sensitive:true events
    // (1 upsert + 1 delete) into the snapshot and active shard so mobile's pre-validation filter is tested.
    const vaultKeyPath = `${PREFIX}/vault.json`
    const vaultHeader = JSON.parse(remote.files.get(vaultKeyPath).toString('utf8'))
    const vaultKey = openVault(PASSPHRASE, vaultHeader)

    const manifestPath = `${PREFIX}/manifests/${DESKTOP_DEVICE}.enc`
    const { gunzipSync } = await import('node:zlib')
    const decodeJsonRemote = (remotePath) => {
      const raw = remote.files.get(remotePath)
      if (!raw) throw new Error(`Missing remote file: ${remotePath}`)
      const dec = decrypt(vaultKey, raw, `clipvault:remote:${remotePath}`)
      return JSON.parse(gunzipSync(dec).toString('utf8'))
    }
    const encodeJsonRemote = (remotePath, obj) => {
      const gz = gzipSync(Buffer.from(JSON.stringify(obj), 'utf8'))
      remote.files.set(remotePath, encrypt(vaultKey, gz, `clipvault:remote:${remotePath}`))
    }

    const manifest = decodeJsonRemote(manifestPath)
    if (!manifest.snapshot?.path || manifest.activeShards.length === 0) {
      throw new Error(`Expected snapshot + activeShards in golden manifest: ${JSON.stringify(manifest)}`)
    }

    // Inject historical sensitive:true upsert into snapshot (desktop ordinaryEvents skips it before validateEvent)
    const snapPath = manifest.snapshot.path
    const snapshotObj = decodeJsonRemote(snapPath)
    const histSensitiveUpsertId = sha256Hex(Buffer.from('historical-sensitive-upsert'))
    snapshotObj.events.push({
      type: 'upsert',
      item: {
        id: histSensitiveUpsertId,
        kind: 'text',
        revision: { at: FIXED_BASE_TIME + 500, deviceId: DESKTOP_DEVICE, seq: 9001 },
        payload: { type: 'sealed', base64: Buffer.from('legacy-sealed').toString('base64') },
        createdAt: FIXED_BASE_TIME + 500,
        updatedAt: FIXED_BASE_TIME + 500,
        byteSize: 16,
        pinned: false,
        favorite: false,
        preview: '敏感剪贴板内容',
        tags: [],
        sensitive: true,
      },
    })
    encodeJsonRemote(snapPath, snapshotObj)

    // Inject historical sensitive:true delete into active shard
    const activeShardPath = manifest.activeShards[0]
    const shardEvents = decodeJsonRemote(activeShardPath)
    const histSensitiveDeleteId = sha256Hex(Buffer.from('historical-sensitive-delete'))
    shardEvents.push({
      type: 'delete',
      id: histSensitiveDeleteId,
      revision: { at: FIXED_BASE_TIME + 99999, deviceId: DESKTOP_DEVICE, seq: 9002 },
      sensitive: true,
    })
    encodeJsonRemote(activeShardPath, shardEvents)

    // Verify desktop's OWN SyncEngine on a fresh peer cleanly pulls the mutated remote (proving valid wire format!)
    const verifyDir = mkdtempSync(path.join(os.tmpdir(), 'clipvault-golden-verify-'))
    try {
      const peerStore = new ClipboardStore({
        dataDir: verifyDir,
        deviceId: 'desktop-verify-peer',
        localKey: randomBytes(32),
        now: clock,
      })
      const peerEngine = new SyncEngine({ store: peerStore, config: syncConfig, now: clock })
      const vs = await peerEngine.syncNow()
      if (vs.state !== 'idle') throw new Error(`Desktop verification peer failed: ${JSON.stringify(vs)}`)
      const pulled = peerStore.search({ limit: 50 })
      const pulledIds = new Set(pulled.items.map((x) => x.id))
      if (pulledIds.has(histSensitiveUpsertId) || pulledIds.has(histSensitiveDeleteId) || pulledIds.has(idToDelete)) {
        throw new Error('Desktop verification peer unexpectedly kept sensitive or deleted item')
      }
      for (const expectedId of [idShort, idLong, idImage, idFiles, idIncremental]) {
        if (!pulledIds.has(expectedId)) throw new Error(`Desktop verification peer missing item ${expectedId}`)
      }
      await peerEngine.stop()
      peerStore.close()
    } finally {
      rmSync(verifyDir, { recursive: true, force: true })
    }

    // Export ONLY the desktop device's files + vault.json + blobs to fixtures/golden-v2/remote/
    const exportedFiles = {}
    const decryptedJsonMap = {}
    const expectedBlobs = {}

    const allKeys = [...remote.files.keys()].sort()
    for (const remoteKey of allKeys) {
      if (remoteKey.includes('desktop-verify-peer')) continue
      const bytes = remote.files.get(remoteKey)
      writeOut(path.join('remote', remoteKey), bytes)
      exportedFiles[remoteKey] = {
        file: `remote/${remoteKey}`,
        size: bytes.length,
        sha256: sha256Hex(bytes),
      }
      if (remoteKey === vaultKeyPath) {
        decryptedJsonMap[remoteKey] = vaultHeader
      } else if (remoteKey.startsWith(`${PREFIX}/blobs/`)) {
        const plainBytes = decrypt(vaultKey, bytes, `clipvault:remote:${remoteKey}`)
        const plainHash = sha256Hex(plainBytes)
        const expectedHmac = createHmac('sha256', vaultKey)
          .update(`clipvault:blob-name:${plainHash}`)
          .digest('hex')
        const expectedBlobPath = `${PREFIX}/blobs/${expectedHmac.slice(0, 2)}/${expectedHmac}.enc`
        if (expectedBlobPath !== remoteKey) {
          throw new Error(`Blob HMAC path mismatch: ${expectedBlobPath} !== ${remoteKey}`)
        }
        expectedBlobs[plainHash] = {
          remotePath: remoteKey,
          hmacHex: expectedHmac,
          plainJsonUtf8: plainBytes.toString('utf8'),
        }
      } else if (remoteKey.endsWith('.enc')) {
        decryptedJsonMap[remoteKey] = decodeJsonRemote(remoteKey)
      }
    }

    const expected = {
      desktopCommit: EXPECTED_DESKTOP_COMMIT,
      passphrase: PASSPHRASE,
      prefix: PREFIX,
      desktopDeviceId: DESKTOP_DEVICE,
      derivedKeyHex: vaultKey.toString('hex'),
      vaultHeader,
      manifestPath,
      snapshotPath: snapPath,
      coveredShards: (manifest.coveredShards ?? []).map((c) => c.path),
      activeShards: manifest.activeShards,
      expectedVisibleItemIds: [idShort, idLong, idImage, idFiles, idIncremental],
      expectedDeletedItemIds: [idToDelete],
      expectedSkippedSensitiveIds: [histSensitiveUpsertId, histSensitiveDeleteId],
      expectedShortText: shortText,
      expectedLongText: longText,
      expectedImageDataUrl: SAMPLE_PNG_DATA_URL,
      expectedIncrementalText: 'Incremental shard text after snapshot: git status --short',
      files: exportedFiles,
      decryptedJson: decryptedJsonMap,
      blobs: expectedBlobs,
    }

    writeOut('expected.json', `${JSON.stringify(expected, null, 2)}\n`)
    console.log(
      `Exported ${Object.keys(exportedFiles).length} golden files (${Object.keys(expectedBlobs).length} blobs) from desktop ${EXPECTED_DESKTOP_COMMIT} to ${outDir}`,
    )
  } finally {
    await remote.close()
    rmSync(tmpDataDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})

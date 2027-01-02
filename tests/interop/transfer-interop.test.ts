import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { loadDesktopModules, resolveDesktopRepoDir } from '../../scripts/load-desktop-modules.mjs'
import { WebDavRemoteStore } from '../../src/core/webdav'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..', '..')
const kotlinTransferInteropDir = path.resolve(
  process.env.KOTLIN_TRANSFER_INTEROP_OUT ||
    path.join(repoRoot, 'modules', 'clipvault-native', 'android', 'build', 'kotlin-transfer-interop-out'),
)
const desktopTransferFixturesDir = path.join(repoRoot, 'fixtures', 'transfer-v1')

interface TransferExportCase {
  label: string
  namespace?: 'transfers' | 'inbox/asr'
  id: string
  name: string
  size: number
  mime: string
  sha256: string
  chunkSize: number
  asrHint?: {
    title?: string
    participants?: string[]
    speakers?: number
  }
}

interface TransferExportManifest {
  version: number
  passphrase: string
  prefix: string
  remoteFiles: string[]
  cases: TransferExportCase[]
}

function sha256FileBytes(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

describe('Cross-repo CVF1 File Transfer bidirectional interoperability (Android Kotlin <-> Desktop Node)', () => {
  it('desktop real TransferManager decrypts and verifies all Kotlin NativeTransferManager CVF1 uploads across transfers & inbox/asr', async () => {
    const manifestPath = path.join(kotlinTransferInteropDir, 'manifest.json')
    if (!existsSync(manifestPath)) {
      throw new Error(
        `Missing Kotlin transfer interop fixture at ${manifestPath}. Run ./gradlew :clipvault-native:testReleaseUnitTest first!`,
      )
    }

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as TransferExportManifest
    expect(manifest.cases.length).toBeGreaterThanOrEqual(7)

    const desktopDir = resolveDesktopRepoDir()
    const desktop = await loadDesktopModules(desktopDir)
    const { TransferManager } = desktop.transfer
    const { mockRemote } = desktop.mock

    const remote = await mockRemote('webdav')
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'clipvault-transfer-interop-'))
    try {
      const seeder = new WebDavRemoteStore({
        type: 'webdav',
        endpoint: remote.config.endpoint,
        username: remote.config.username,
        password: remote.config.password,
      })
      const verifiedDirs = new Set<string>()
      for (const remoteKey of manifest.remoteFiles) {
        const raw = readFileSync(path.join(kotlinTransferInteropDir, 'remote', remoteKey))
        const dir = remoteKey.includes('/') ? remoteKey.slice(0, remoteKey.lastIndexOf('/')) : ''
        if (dir) await seeder.ensureDir(dir, verifiedDirs)
        await seeder.put(remoteKey, raw)
      }

      const transferCases = manifest.cases.filter((c) => (c.namespace ?? 'transfers') === 'transfers')
      const asrCases = manifest.cases.filter((c) => c.namespace === 'inbox/asr')
      expect(transferCases.length).toBeGreaterThanOrEqual(5)
      expect(asrCases.length).toBeGreaterThanOrEqual(2)

      const makeManager = (namespace: 'transfers' | 'inbox/asr') =>
        new TransferManager({
          config: {
            enabled: true,
            remote: remote.config,
            prefix: manifest.prefix,
            imageLimitBytes: 10 * 1024 * 1024,
            passphrase: manifest.passphrase,
          },
          namespace,
          cacheDir: path.join(tmpDir, `transfer-cache-${namespace.replace('/', '_')}`),
          deviceId: 'desktop-interop-receiver',
          senderLabel: 'Desktop Interop',
        })

      const transferMgr = makeManager('transfers')
      const asrMgr = makeManager('inbox/asr')

      const listedTransfers = await transferMgr.listTransfers({ forceSweep: false })
      const listedAsr = await asrMgr.listTransfers({ forceSweep: false })
      expect(listedTransfers).toHaveLength(transferCases.length)
      expect(listedAsr).toHaveLength(asrCases.length)

      const verifyNamespace = async (mgr: any, listed: any[], cases: TransferExportCase[]) => {
        for (const c of cases) {
          const item = listed.find((it: { id: string }) => it.id === c.id)
          expect(item, `Missing Kotlin-uploaded transfer ${c.label} (${c.id})`).toBeTruthy()
          expect(item.name).toBe(c.name)
          expect(item.size).toBe(c.size)
          expect(item.sha256).toBe(c.sha256)
          expect(item.chunkSize).toBe(c.chunkSize)
          expect(item.layout).toBe('single')
          expect(item.unsupportedLayout).toBeUndefined()
          if (c.asrHint) {
            expect(item.asrHint).toEqual(c.asrHint)
          } else {
            expect(item.asrHint).toBeUndefined()
          }

          const destPath = path.join(tmpDir, `out-${c.label}-${c.id}.bin`)
          const downloaded = await mgr.downloadToFile(item, destPath)
          expect(downloaded.sha256).toBe(c.sha256)
          expect(statSync(destPath).size).toBe(c.size)
          expect(sha256FileBytes(destPath)).toBe(c.sha256)
        }
      }

      await verifyNamespace(transferMgr, listedTransfers, transferCases)
      await verifyNamespace(asrMgr, listedAsr, asrCases)

      // Verify desktop manual delete cleans Kotlin-uploaded transfer cleanly without affecting local saved files
      const delTarget = transferCases[0]
      await transferMgr.deleteTransfer(delTarget.id)
      const afterDelete = await transferMgr.listTransfers({ forceSweep: false })
      expect(afterDelete).toHaveLength(transferCases.length - 1)
      expect(afterDelete.some((it: { id: string }) => it.id === delTarget.id)).toBe(false)

      // Cross-namespace AAD rejection: copy Kotlin inbox/asr item into transfers/ and verify desktop rejects it
      const sampleAsr = asrCases[0]
      const rawAsrMeta = readFileSync(
        path.join(kotlinTransferInteropDir, 'remote', `${manifest.prefix}/inbox/asr/items/${sampleAsr.id}.meta.enc`),
      )
      const rawAsrData = readFileSync(
        path.join(kotlinTransferInteropDir, 'remote', `${manifest.prefix}/inbox/asr/data/${sampleAsr.id}.bin.enc`),
      )
      await seeder.put(`${manifest.prefix}/transfers/items/${sampleAsr.id}.meta.enc`, rawAsrMeta)
      await seeder.put(`${manifest.prefix}/transfers/data/${sampleAsr.id}.bin.enc`, rawAsrData)
      await expect(transferMgr.getTransferMeta(sampleAsr.id)).rejects.toThrow()
      const sampleAsrItem = listedAsr.find((it: { id: string }) => it.id === sampleAsr.id)
      const badCrossDest = path.join(tmpDir, `cross-${sampleAsr.id}.bin`)
      await expect(transferMgr.downloadToFile(sampleAsrItem, badCrossDest)).rejects.toThrow()
      expect(existsSync(badCrossDest)).toBe(false)

      transferMgr.dispose()
      asrMgr.dispose()
    } finally {
      await remote.close()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('desktop TransferManager matches fixtures/transfer-v1 golden vector set across transfers & inbox/asr (Desktop -> Kotlin direction)', async () => {
    const manifestPath = path.join(desktopTransferFixturesDir, 'manifest.json')
    expect(existsSync(manifestPath)).toBe(true)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as TransferExportManifest & {
      negativeBaseCaseId: string
      negativeFiles: string[]
    }

    const desktopDir = resolveDesktopRepoDir()
    const desktop = await loadDesktopModules(desktopDir)
    const { TransferManager } = desktop.transfer
    const { mockRemote } = desktop.mock

    const remote = await mockRemote('webdav')
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'clipvault-transfer-golden-'))
    try {
      const seeder = new WebDavRemoteStore({
        type: 'webdav',
        endpoint: remote.config.endpoint,
        username: remote.config.username,
        password: remote.config.password,
      })
      const verifiedDirs = new Set<string>()
      for (const remoteKey of manifest.remoteFiles) {
        const raw = readFileSync(path.join(desktopTransferFixturesDir, 'remote', remoteKey))
        const dir = remoteKey.includes('/') ? remoteKey.slice(0, remoteKey.lastIndexOf('/')) : ''
        if (dir) await seeder.ensureDir(dir, verifiedDirs)
        await seeder.put(remoteKey, raw)
      }

      const makeManager = (namespace: 'transfers' | 'inbox/asr') =>
        new TransferManager({
          config: {
            enabled: true,
            remote: remote.config,
            prefix: manifest.prefix,
            imageLimitBytes: 10 * 1024 * 1024,
            passphrase: manifest.passphrase,
          },
          namespace,
          cacheDir: path.join(tmpDir, `transfer-cache-${namespace.replace('/', '_')}`),
          deviceId: 'desktop-golden-verifier',
          senderLabel: 'Desktop Verifier',
        })

      const transferMgr = makeManager('transfers')
      const asrMgr = makeManager('inbox/asr')
      const transferCases = manifest.cases.filter((c) => (c.namespace ?? 'transfers') === 'transfers')
      const asrCases = manifest.cases.filter((c) => c.namespace === 'inbox/asr')
      expect(asrCases.length).toBeGreaterThanOrEqual(2)

      const listedTransfers = await transferMgr.listTransfers({ forceSweep: false })
      const listedAsr = await asrMgr.listTransfers({ forceSweep: false })
      expect(listedTransfers).toHaveLength(transferCases.length)
      expect(listedAsr).toHaveLength(asrCases.length)

      for (const [mgr, listed, subset] of [
        [transferMgr, listedTransfers, transferCases] as const,
        [asrMgr, listedAsr, asrCases] as const,
      ]) {
        for (const c of subset) {
          const item = listed.find((it: { id: string }) => it.id === c.id)
          expect(item).toBeTruthy()
          if (c.asrHint) expect(item.asrHint).toEqual(c.asrHint)
          const destPath = path.join(tmpDir, `golden-${c.id}.bin`)
          await mgr.downloadToFile(item, destPath)
          expect(sha256FileBytes(destPath)).toBe(c.sha256)
        }
      }

      // Every negative fixture must fail decryption and leave no destination file behind
      const baseItem = listedTransfers.find((it: { id: string }) => it.id === manifest.negativeBaseCaseId)
      expect(baseItem).toBeTruthy()
      for (const rel of manifest.negativeFiles) {
        const badBytes = readFileSync(path.join(desktopTransferFixturesDir, rel))
        await seeder.put(`${manifest.prefix}/transfers/data/${manifest.negativeBaseCaseId}.bin.enc`, badBytes)
        const badDest = path.join(tmpDir, `bad-${path.basename(rel)}`)
        await expect(transferMgr.downloadToFile(baseItem, badDest)).rejects.toThrow()
        expect(existsSync(badDest)).toBe(false)
      }

      transferMgr.dispose()
      asrMgr.dispose()
    } finally {
      await remote.close()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

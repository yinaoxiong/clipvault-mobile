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

interface TransferExportManifest {
  version: number
  passphrase: string
  prefix: string
  remoteFiles: string[]
  cases: Array<{
    label: string
    id: string
    name: string
    size: number
    mime: string
    sha256: string
    chunkSize: number
  }>
}

function sha256FileBytes(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

describe('Cross-repo CVF1 File Transfer bidirectional interoperability (Android Kotlin <-> Desktop Node)', () => {
  it('desktop real TransferManager decrypts and verifies all Kotlin NativeTransferManager CVF1 uploads byte-for-byte', async () => {
    const manifestPath = path.join(kotlinTransferInteropDir, 'manifest.json')
    if (!existsSync(manifestPath)) {
      throw new Error(
        `Missing Kotlin transfer interop fixture at ${manifestPath}. Run ./gradlew :clipvault-native:testReleaseUnitTest first!`,
      )
    }

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as TransferExportManifest
    expect(manifest.cases.length).toBeGreaterThanOrEqual(5)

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

      const manager = new TransferManager({
        config: {
          enabled: true,
          remote: remote.config,
          prefix: manifest.prefix,
          imageLimitBytes: 10 * 1024 * 1024,
          passphrase: manifest.passphrase,
        },
        cacheDir: path.join(tmpDir, 'transfer-cache'),
        deviceId: 'desktop-interop-receiver',
        senderLabel: 'Desktop Interop',
      })

      const listed = await manager.listTransfers({ forceSweep: false })
      expect(listed).toHaveLength(manifest.cases.length)

      for (const c of manifest.cases) {
        const item = listed.find((it: { id: string }) => it.id === c.id)
        expect(item, `Missing Kotlin-uploaded transfer ${c.label} (${c.id})`).toBeTruthy()
        expect(item.name).toBe(c.name)
        expect(item.size).toBe(c.size)
        expect(item.sha256).toBe(c.sha256)
        expect(item.chunkSize).toBe(c.chunkSize)
        expect(item.layout).toBe('single')
        expect(item.unsupportedLayout).toBeUndefined()

        const destPath = path.join(tmpDir, `out-${c.label}-${c.id}.bin`)
        const downloaded = await manager.downloadToFile(item, destPath)
        expect(downloaded.sha256).toBe(c.sha256)
        expect(statSync(destPath).size).toBe(c.size)
        expect(sha256FileBytes(destPath)).toBe(c.sha256)
      }

      // Verify desktop manual delete cleans Kotlin-uploaded transfer cleanly without affecting local saved files
      const delTarget = manifest.cases[0]
      await manager.deleteTransfer(delTarget.id)
      const afterDelete = await manager.listTransfers({ forceSweep: false })
      expect(afterDelete).toHaveLength(manifest.cases.length - 1)
      expect(afterDelete.some((it: { id: string }) => it.id === delTarget.id)).toBe(false)

      manager.dispose()
    } finally {
      await remote.close()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('desktop TransferManager matches fixtures/transfer-v1 golden vector set (Desktop -> Kotlin direction)', async () => {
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

      const manager = new TransferManager({
        config: {
          enabled: true,
          remote: remote.config,
          prefix: manifest.prefix,
          imageLimitBytes: 10 * 1024 * 1024,
          passphrase: manifest.passphrase,
        },
        cacheDir: path.join(tmpDir, 'transfer-cache'),
        deviceId: 'desktop-golden-verifier',
        senderLabel: 'Desktop Verifier',
      })

      const listed = await manager.listTransfers({ forceSweep: false })
      expect(listed).toHaveLength(manifest.cases.length)
      for (const c of manifest.cases) {
        const item = listed.find((it: { id: string }) => it.id === c.id)
        expect(item).toBeTruthy()
        const destPath = path.join(tmpDir, `golden-${c.id}.bin`)
        await manager.downloadToFile(item, destPath)
        expect(sha256FileBytes(destPath)).toBe(c.sha256)
      }

      // Every negative fixture must fail decryption and leave no destination file behind
      const baseItem = listed.find((it: { id: string }) => it.id === manifest.negativeBaseCaseId)
      expect(baseItem).toBeTruthy()
      for (const rel of manifest.negativeFiles) {
        const badBytes = readFileSync(path.join(desktopTransferFixturesDir, rel))
        await seeder.put(`${manifest.prefix}/transfers/data/${manifest.negativeBaseCaseId}.bin.enc`, badBytes)
        const badDest = path.join(tmpDir, `bad-${path.basename(rel)}`)
        await expect(manager.downloadToFile(baseItem, badDest)).rejects.toThrow()
        expect(existsSync(badDest)).toBe(false)
      }

      manager.dispose()
    } finally {
      await remote.close()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

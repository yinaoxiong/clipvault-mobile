import { bytesToUtf8 } from './encoding'
import {
  EVENT_LIMIT_BYTES,
  joinRemotePath,
  MANIFEST_LIMIT_BYTES,
  manifestDevice,
  manifestFingerprint,
  mergeEvent,
  normalizePrefix,
  ordinaryEvents,
  shardDevice,
  SNAPSHOT_LIMIT_BYTES,
  validateManifest,
  validateSnapshot,
  validateStoredClip,
  versionedSnapshotInfo,
} from './protocol'
import type { MobileClipboardStore, PeerCursor } from './storage'
import type {
  BlobCache,
  ClipContent,
  CryptoProvider,
  DeviceManifest,
  MobileSyncConfig,
  RemoteObject,
  RemoteStore,
  SnapshotRecord,
  StorageEvent,
  SyncStatus,
} from './types'

export interface SyncEngineOptions {
  store: MobileClipboardStore
  remote: RemoteStore
  crypto: CryptoProvider
  blobCache: BlobCache
  config: MobileSyncConfig
  drainOutbox?: () => Promise<string[]>
  consumeSaltChangedFlag?: () => Promise<boolean>
  now?: () => number
  onStatus?: (status: SyncStatus) => void
}

const SHARD_CONCURRENCY = 4

class EngineDisposedError extends Error {
  constructor() {
    super('MobileSyncEngine disposed')
  }
}

export class MobileSyncEngine {
  private readonly prefix: string
  private readonly targetKey: string
  private readonly clock: () => number
  private cachedKey?: { saltBase64: string; keyBase64: string }
  private activePull?: Promise<PullResult>
  private disposed = false

  constructor(private readonly opts: SyncEngineOptions) {
    this.prefix = normalizePrefix(opts.config.prefix)
    this.targetKey = `${opts.config.endpoint.trim()}|${this.prefix}|${opts.config.username.trim()}`
    this.clock = opts.now ?? (() => Date.now())
  }

  dispose(): void {
    this.disposed = true
    this.cachedKey = undefined
  }

  isDisposed(): boolean {
    return this.disposed
  }

  private assertActive(): void {
    if (this.disposed) throw new EngineDisposedError()
  }

  private path(rel: string): string {
    return joinRemotePath(this.prefix, rel)
  }

  private emit(status: SyncStatus) {
    if (this.disposed) return
    this.opts.onStatus?.(status)
  }

  async drainLocalOutbox(): Promise<boolean> {
    if (this.disposed || !this.opts.drainOutbox) return false
    const rawItems = await this.opts.drainOutbox()
    if (this.disposed || !rawItems.length) return false
    const validClips = []
    for (const raw of rawItems) {
      try {
        validClips.push(validateStoredClip(JSON.parse(raw)))
      } catch {
        // Ignore malformed outbox entry
      }
    }
    if (this.disposed || !validClips.length) return false
    return this.opts.store.applyOutboxClips(validClips)
  }

  private async ensureVaultKey(): Promise<{ keyBase64: string; saltBase64: string }> {
    this.assertActive()
    const prevTarget = this.opts.store.getMeta('target_key')
    const nativeReset = this.opts.consumeSaltChangedFlag ? await this.opts.consumeSaltChangedFlag() : false
    this.assertActive()
    if (nativeReset || (prevTarget && prevTarget !== this.targetKey)) {
      this.cachedKey = undefined
      this.opts.store.resetSyncCursors(prevTarget !== undefined && prevTarget !== this.targetKey)
    }

    const vaultPath = this.path('vault.json')
    const headerBytes = await this.opts.remote.get(vaultPath)
    this.assertActive()
    if (!headerBytes) {
      throw new Error('云端未找到 vault.json，请先在电脑端开启同步或检查目录前缀')
    }
    const vaultJson = bytesToUtf8(headerBytes)
    const parsed = JSON.parse(vaultJson) as { salt?: string }
    const savedSalt = this.opts.store.getMeta('vault_salt')
    if (parsed.salt && savedSalt && parsed.salt !== savedSalt) {
      // Remote vault salt rotated -> invalidate cached key & reset peer cursors cleanly
      this.cachedKey = undefined
      this.opts.store.resetSyncCursors(false)
    }
    if (this.cachedKey && parsed.salt && this.cachedKey.saltBase64 === parsed.salt) {
      this.opts.store.setMeta('target_key', this.targetKey)
      return this.cachedKey
    }
    const opened = await this.opts.crypto.openVault(this.opts.config.passphrase, vaultJson)
    this.assertActive()
    this.cachedKey = opened
    this.opts.store.setMeta('vault_salt', opened.saltBase64)
    this.opts.store.setMeta('target_key', this.targetKey)
    return opened
  }

  private async readManifest(path: string, keyBase64: string, device: string): Promise<DeviceManifest | undefined> {
    const raw = await this.opts.remote.get(path)
    if (!raw) return undefined
    const jsonText = await this.opts.crypto.decryptRemoteJson(path, keyBase64, raw, MANIFEST_LIMIT_BYTES)
    return validateManifest(JSON.parse(jsonText), device, this.prefix)
  }

  private async readSnapshot(path: string, keyBase64: string, device: string) {
    const raw = await this.opts.remote.get(path)
    if (!raw) return undefined
    const jsonText = await this.opts.crypto.decryptRemoteJson(path, keyBase64, raw, SNAPSHOT_LIMIT_BYTES)
    return validateSnapshot(JSON.parse(jsonText), device, this.prefix)
  }

  private async readShard(path: string, keyBase64: string, required: boolean): Promise<StorageEvent[] | undefined> {
    const raw = await this.opts.remote.get(path)
    if (!raw) {
      if (required) throw new Error(`Missing required active shard: ${path}`)
      return undefined
    }
    const jsonText = await this.opts.crypto.decryptRemoteJson(path, keyBase64, raw, EVENT_LIMIT_BYTES)
    const parsed = JSON.parse(jsonText) as unknown
    if (!Array.isArray(parsed) || parsed.length > 20) {
      throw new Error('Invalid encrypted event shard')
    }
    const events = ordinaryEvents(parsed)
    const device = shardDevice(path, this.prefix)
    if (!device || events.some((ev) => (ev.type === 'upsert' ? ev.item.revision.deviceId : ev.revision.deviceId) !== device)) {
      throw new Error('Encrypted event shard identity mismatch')
    }
    return events
  }

  pull(): Promise<PullResult> {
    if (this.disposed) {
      return Promise.resolve({
        changed: false,
        fetchedPeers: 0,
        skippedPeers: 0,
        fallbackSnapshots: 0,
        lastSyncedAt: 0,
      })
    }
    this.activePull ??= this.performPull().finally(() => {
      this.activePull = undefined
    })
    return this.activePull
  }

  private async performPull(): Promise<PullResult> {
    const emptyResult: PullResult = {
      changed: false,
      fetchedPeers: 0,
      skippedPeers: 0,
      fallbackSnapshots: 0,
      lastSyncedAt: 0,
    }
    if (this.disposed) return emptyResult
    this.emit({ state: 'syncing', detail: '检查云端更新…' })
    try {
      const outboxChanged = await this.drainLocalOutbox()
      this.assertActive()
      const { keyBase64 } = await this.ensureVaultKey()
      this.assertActive()

      const remoteManifests = await this.opts.remote.list(this.path('manifests/'))
      this.assertActive()
      const peers = new Map<string, RemoteObject>()
      for (const obj of remoteManifests) {
        const peer = manifestDevice(obj.key, this.prefix)
        if (peer) peers.set(peer, obj)
      }

      const cursors = this.opts.store.listPeerCursors()
      const seenShards = this.opts.store.listSeenShards()
      const winners = new Map<string, StorageEvent>()
      const observedShards: Array<{ shardPath: string; peerDeviceId: string }> = []
      const observedSet = new Set<string>()
      const batchWatermark = new Map<string, number>()

      const mergeBatch = (events: StorageEvent[], watermark = 0) => {
        for (const ev of events) {
          if (ev.type === 'upsert') {
            const { deviceId, seq } = ev.item.revision
            if (seq <= watermark) continue
            if (seq > (batchWatermark.get(deviceId) ?? 0)) {
              batchWatermark.set(deviceId, seq)
            }
          }
          mergeEvent(winners, ev)
        }
      }

      const fetchedManifests = new Map<string, { manifest: DeviceManifest; fp?: string }>()
      const advancedSnaps = new Map<string, SnapshotRecord>()
      const snapshotsToLoad: Array<{ path: string; device: string }> = []
      const manifestShardPaths: string[] = []
      const requiredActiveShards = new Set<string>()
      const coveredShardOwner = new Map<string, { peer: string; snap: SnapshotRecord }>()
      let skippedPeers = 0

      for (const [peer, obj] of peers) {
        this.assertActive()
        const fp = manifestFingerprint(obj)
        const cursor = cursors.get(peer)
        if (fp !== undefined && cursor?.manifestFp === fp) {
          skippedPeers++
          continue
        }
        const manifest = await this.readManifest(obj.key, keyBase64, peer)
        this.assertActive()
        if (!manifest) throw new Error(`Missing encrypted device manifest: ${obj.key}`)
        fetchedManifests.set(peer, { manifest, fp })

        const snap = manifest.snapshot
        if (snap && cursor?.loadedSnapshotPath !== snap.path) {
          const hasCursor = Boolean(cursor?.loadedSnapshotPath) || [...seenShards].some((s) => shardDevice(s, this.prefix) === peer)
          const peerKnownSeq = cursor?.snapSeq ?? 0
          const gcThroughSeq = manifest.gcCoveredThroughSeq ?? 0
          if (hasCursor && gcThroughSeq <= peerKnownSeq) {
            for (const entry of manifest.coveredShards ?? []) {
              manifestShardPaths.push(entry.path)
              coveredShardOwner.set(entry.path, { peer, snap })
            }
            advancedSnaps.set(peer, snap)
          } else {
            snapshotsToLoad.push({ path: snap.path, device: peer })
            advancedSnaps.set(peer, snap)
          }
        }
        for (const shard of manifest.activeShards) {
          manifestShardPaths.push(shard)
          requiredActiveShards.add(shard)
        }
      }

      const applySnapshot = async (path: string, device: string) => {
        this.assertActive()
        const snap = await this.readSnapshot(path, keyBase64, device)
        this.assertActive()
        if (!snap) throw new Error(`Missing encrypted device snapshot: ${path}`)
        const wm = cursors.get(device)?.seqWatermark ?? 0
        mergeBatch(snap.events, wm)
        for (const coveredPath of snap.covered) {
          if (!observedSet.has(coveredPath)) {
            observedSet.add(coveredPath)
            observedShards.push({ shardPath: coveredPath, peerDeviceId: device })
          }
        }
      }

      for (const { path, device } of snapshotsToLoad) {
        await applySnapshot(path, device)
      }

      // Deduplicate shards to fetch
      const shardsToRead: string[] = []
      const seenCandidate = new Set<string>()
      for (const p of manifestShardPaths) {
        if (seenShards.has(p) || observedSet.has(p) || seenCandidate.has(p)) continue
        seenCandidate.add(p)
        shardsToRead.push(p)
      }

      const fallbackSnapshotPeers = new Map<string, SnapshotRecord>()
      for (let i = 0; i < shardsToRead.length; i += SHARD_CONCURRENCY) {
        this.assertActive()
        const batch = shardsToRead.slice(i, i + SHARD_CONCURRENCY)
        const results = await Promise.all(
          batch.map((p) => this.readShard(p, keyBase64, requiredActiveShards.has(p))),
        )
        this.assertActive()
        for (let j = 0; j < batch.length; j++) {
          const shardPath = batch[j]
          const events = results[j]
          const owner = shardDevice(shardPath, this.prefix)!
          if (events) {
            const coveredInfo = coveredShardOwner.get(shardPath)
            mergeBatch(events, coveredInfo ? (cursors.get(coveredInfo.peer)?.seqWatermark ?? 0) : 0)
            if (!observedSet.has(shardPath)) {
              observedSet.add(shardPath)
              observedShards.push({ shardPath, peerDeviceId: owner })
            }
          } else {
            // Covered shard returned 404 (peer GC'd it): fall back to its covering snapshot!
            const coveredInfo = coveredShardOwner.get(shardPath)
            if (coveredInfo) fallbackSnapshotPeers.set(coveredInfo.peer, coveredInfo.snap)
          }
        }
      }

      for (const [peer, snap] of fallbackSnapshotPeers) {
        await applySnapshot(snap.path, peer)
      }

      // Final ownership check immediately before committing ANY mutation to shared SQLite
      this.assertActive()
      const remoteChanged = this.opts.store.applyRemoteEvents([...winners.values()])

      // Commit cursors & seen shards ONLY after SQLite events persisted cleanly
      this.opts.store.markSeenShards(observedShards)

      for (const [peer] of cursors) {
        if (!peers.has(peer)) {
          this.opts.store.deletePeerCursor(peer)
        }
      }

      for (const [peer, { manifest, fp }] of fetchedManifests) {
        const prev = cursors.get(peer)
        const snap = advancedSnaps.get(peer) ?? (manifest.snapshot && prev?.loadedSnapshotPath === manifest.snapshot.path ? manifest.snapshot : undefined)
        const snapSeq = snap ? (versionedSnapshotInfo(snap.path, this.prefix)?.seq ?? prev?.snapSeq ?? 0) : (prev?.snapSeq ?? 0)
        const nextCursor: PeerCursor = {
          peerDeviceId: peer,
          manifestFp: fp,
          loadedSnapshotPath: snap?.path ?? prev?.loadedSnapshotPath,
          snapSeq: Math.max(prev?.snapSeq ?? 0, snapSeq),
          seqWatermark: Math.max(prev?.seqWatermark ?? 0, batchWatermark.get(peer) ?? 0),
        }
        this.opts.store.savePeerCursor(nextCursor)

        if (manifest.snapshot && nextCursor.loadedSnapshotPath === manifest.snapshot.path) {
          const keep = new Set<string>([
            ...manifest.activeShards,
            ...(manifest.coveredShards ?? []).map((c) => c.path),
          ])
          this.opts.store.pruneSeenShardsForPeer(peer, keep)
        }
      }

      const now = this.clock()
      this.opts.store.setMeta('last_synced_at', String(now))
      this.emit({ state: 'idle', lastSyncedAt: now })
      return {
        changed: outboxChanged || remoteChanged,
        fetchedPeers: fetchedManifests.size,
        skippedPeers,
        fallbackSnapshots: fallbackSnapshotPeers.size,
        lastSyncedAt: now,
      }
    } catch (err) {
      if (err instanceof EngineDisposedError || this.disposed) {
        return emptyResult
      }
      const msg = err instanceof Error ? err.message : String(err)
      if (/auth tag|decrypt|unable to authenticate|bad tag|passphrase/i.test(msg)) {
        this.cachedKey = undefined
      }
      this.emit({ state: 'error', error: msg })
      throw err
    }
  }

  /**
   * Lazy-loads full content for a clip item (text > 4 KiB or image blob).
   * Checks local blob cache first; on miss, fetches encrypted blob from WebDAV,
   * decrypts, verifies SHA-256 integrity against item's blob hash, and caches locally.
   */
  async fetchItemContent(id: string): Promise<ClipContent | null> {
    const item = this.opts.store.getItem(id)
    if (!item) return null
    if (item.payload.type === 'inline') return item.payload.content

    const hash = item.payload.hash
    const cached = await this.opts.blobCache.read(hash)
    if (cached) {
      return JSON.parse(cached) as ClipContent
    }

    if (this.disposed) return null
    const { keyBase64 } = await this.ensureVaultKey()
    const remotePath = await this.opts.crypto.blobRemotePath(this.prefix, keyBase64, hash)
    const encBytes = await this.opts.remote.get(remotePath)
    this.assertActive()
    if (!encBytes) {
      throw new Error('云端附件不存在，可能已被桌面端清理')
    }
    const plainBytes = await this.opts.crypto.decryptRemoteBytes(remotePath, keyBase64, encBytes)
    this.assertActive()
    const actualHash = await this.opts.crypto.sha256Hex(plainBytes)
    if (actualHash !== hash) {
      throw new Error('附件完整性校验失败（SHA-256 不匹配）')
    }
    const plainText = bytesToUtf8(plainBytes)
    await this.opts.blobCache.write(hash, plainText)
    return JSON.parse(plainText) as ClipContent
  }
}

export interface PullResult {
  changed: boolean
  fetchedPeers: number
  skippedPeers: number
  fallbackSnapshots: number
  lastSyncedAt: number
}

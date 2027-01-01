import { utf8ByteLength } from './encoding'
import { keyParts } from './webdav'
import type {
  ClipContent,
  CoveredShardRecord,
  DeviceManifest,
  DeviceSnapshot,
  RemoteObject,
  Revision,
  SnapshotRecord,
  StorageEvent,
  StoredClip,
} from './types'

export const MANIFEST_LIMIT_BYTES = 32 * 1024 * 1024
export const EVENT_LIMIT_BYTES = 4 * 1024 * 1024
export const SNAPSHOT_LIMIT_BYTES = 64 * 1024 * 1024

const SHA256_REGEX = /^[0-9a-f]{64}$/
const DEVICE_REGEX = /^[\w-]{1,100}$/

export function normalizePrefix(prefix: string): string {
  return keyParts(prefix, true).join('/')
}

export function joinRemotePath(prefix: string, relative: string): string {
  const cleanPrefix = normalizePrefix(prefix)
  const cleanRel = relative.replace(/^\/+/, '')
  return cleanPrefix ? `${cleanPrefix}/${cleanRel}` : cleanRel
}

export function compareRevision(left: Revision, right: Revision): number {
  return (
    left.at - right.at ||
    (left.deviceId < right.deviceId ? -1 : left.deviceId > right.deviceId ? 1 : 0) ||
    left.seq - right.seq
  )
}

export function eventId(event: StorageEvent): string {
  return event.type === 'upsert' ? event.item.id : event.id
}

export function eventRevision(event: StorageEvent): Revision {
  return event.type === 'upsert' ? event.item.revision : event.revision
}

export function mergeEvent(events: Map<string, StorageEvent>, event: StorageEvent): void {
  const id = eventId(event)
  const old = events.get(id)
  const cmp = old ? compareRevision(eventRevision(event), eventRevision(old)) : 1
  if (cmp > 0 || (cmp === 0 && event.type === 'delete')) {
    events.set(id, event)
  }
}

export function manifestFingerprint(obj: RemoteObject): string | undefined {
  // Require ETag for cache hits; second-resolution Last-Modified alone can miss same-second updates.
  if (!obj.etag) return undefined
  return `${obj.etag}|${obj.lastModified ?? ''}|${obj.size ?? ''}`
}

export function manifestDevice(path: string, prefix: string): string | undefined {
  const root = joinRemotePath(prefix, 'manifests/')
  if (!path.startsWith(root) || !path.endsWith('.enc')) return undefined
  const device = path.slice(root.length, -4)
  return !device.includes('/') && DEVICE_REGEX.test(device) ? device : undefined
}

export function shardDevice(path: string, prefix: string): string | undefined {
  const root = joinRemotePath(prefix, 'events/')
  if (!path.startsWith(root)) return undefined
  const parts = path.slice(root.length).split('/')
  if (parts.length !== 2) return undefined
  const [device, filename] = parts
  return DEVICE_REGEX.test(device) && /^\d+-\d+\.enc$/.test(filename) ? device : undefined
}

export function versionedSnapshotInfo(
  path: string,
  prefix: string,
): { device: string; timestamp: number; seq: number } | undefined {
  const root = joinRemotePath(prefix, 'snapshots/')
  if (!path.startsWith(root)) return undefined
  const parts = path.slice(root.length).split('/')
  if (parts.length !== 2) return undefined
  const [device, filename] = parts
  if (!DEVICE_REGEX.test(device)) return undefined
  const match = /^(\d+)-(\d+)\.enc$/.exec(filename)
  if (!match) return undefined
  const timestamp = Number(match[1])
  const seq = Number(match[2])
  if (!Number.isSafeInteger(timestamp) || !Number.isSafeInteger(seq)) return undefined
  return { device, timestamp, seq }
}

function validRevision(value: unknown): value is Revision {
  const rev = value as Partial<Revision> | undefined
  return (
    !!rev &&
    Number.isSafeInteger(rev.at) &&
    rev.at! >= 0 &&
    typeof rev.deviceId === 'string' &&
    DEVICE_REGEX.test(rev.deviceId) &&
    Number.isSafeInteger(rev.seq) &&
    rev.seq! >= 1
  )
}

function validInline(content: ClipContent | undefined): boolean {
  if (content?.kind === 'text') {
    return typeof content.text === 'string' && utf8ByteLength(content.text) <= 4096
  }
  if (content?.kind !== 'files' || !Array.isArray(content.files)) return false
  if (utf8ByteLength(JSON.stringify(content)) >= EVENT_LIMIT_BYTES) return false
  return content.files.every(
    (file) =>
      !!file &&
      typeof file.path === 'string' &&
      typeof file.name === 'string' &&
      (file.isDirectory === undefined || typeof file.isDirectory === 'boolean'),
  )
}

/**
 * Filter historical sensitive:true upserts and deletes BEFORE validateEvent
 * (matching desktop ordinaryEvents in utools-clipvault src/preload/sync/index.ts:145-150).
 */
export function ordinaryEvents(values: unknown[]): StorageEvent[] {
  return values
    .filter((value) => {
      const raw = value as { sensitive?: unknown; item?: { sensitive?: unknown } } | null
      return raw?.sensitive !== true && raw?.item?.sensitive !== true
    })
    .map(validateEvent)
}

export function validateStoredClip(value: unknown): StoredClip {
  const item = value as Partial<StoredClip> | undefined
  if (!item || typeof item !== 'object') throw new Error('Invalid clipboard item')
  const {
    id,
    kind,
    revision,
    payload,
    createdAt,
    updatedAt,
    byteSize,
    pinned,
    favorite,
    preview,
    tags,
    remark,
    sourceApp,
    unmarkedFrom,
    contentHash,
  } = item
  if (
    typeof id !== 'string' ||
    !SHA256_REGEX.test(id) ||
    !['text', 'image', 'files'].includes(kind ?? '') ||
    !validRevision(revision) ||
    item.sensitive !== false ||
    !Number.isSafeInteger(createdAt) ||
    createdAt! < 0 ||
    createdAt! > updatedAt! ||
    updatedAt !== revision.at ||
    !Number.isSafeInteger(byteSize) ||
    byteSize! < 0 ||
    typeof preview !== 'string' ||
    preview.length > 320 ||
    typeof pinned !== 'boolean' ||
    typeof favorite !== 'boolean' ||
    !Array.isArray(tags) ||
    tags.some((t) => typeof t !== 'string') ||
    (remark !== undefined && (typeof remark !== 'string' || remark.length > 200)) ||
    (sourceApp !== undefined && typeof sourceApp !== 'string') ||
    (unmarkedFrom !== undefined && (typeof unmarkedFrom !== 'string' || !SHA256_REGEX.test(unmarkedFrom))) ||
    (contentHash !== undefined &&
      (typeof contentHash !== 'string' || !SHA256_REGEX.test(contentHash) || contentHash === id))
  ) {
    throw new Error('Invalid encrypted clipboard item')
  }

  const validPayload =
    !!payload &&
    ((payload.type === 'blob' &&
      payload.encrypted === false &&
      typeof payload.hash === 'string' &&
      SHA256_REGEX.test(payload.hash)) ||
      (payload.type === 'inline' && payload.content?.kind === kind && validInline(payload.content)))
  if (!validPayload) {
    throw new Error('Invalid encrypted clipboard payload')
  }

  const cleanTags: string[] = []
  const seenTags = new Set<string>()
  for (const rawTag of tags) {
    const trimmed = rawTag.trim().slice(0, 64)
    if (!trimmed || seenTags.has(trimmed)) continue
    seenTags.add(trimmed)
    cleanTags.push(trimmed)
    if (cleanTags.length >= 50) break
  }
  const cleanRemark = remark?.trim().slice(0, 200) || undefined
  return {
    id,
    kind: kind!,
    revision: { ...revision },
    payload: payload!,
    createdAt: createdAt!,
    updatedAt: updatedAt!,
    byteSize: byteSize!,
    pinned,
    favorite,
    preview,
    tags: cleanTags,
    ...(cleanRemark ? { remark: cleanRemark } : {}),
    sensitive: false,
    ...(sourceApp !== undefined ? { sourceApp } : {}),
    ...(unmarkedFrom !== undefined ? { unmarkedFrom } : {}),
    ...(contentHash !== undefined ? { contentHash } : {}),
  }
}

export function validateEvent(value: unknown): StorageEvent {
  const raw = value as { type?: unknown; id?: unknown; revision?: unknown; item?: unknown } | undefined
  if (!raw || typeof raw !== 'object') throw new Error('Invalid encrypted clipboard event')
  if (raw.type === 'delete' && typeof raw.id === 'string' && SHA256_REGEX.test(raw.id) && validRevision(raw.revision)) {
    return { type: 'delete', id: raw.id, revision: { ...raw.revision } }
  }
  if (raw.type !== 'upsert' || !raw.item) throw new Error('Invalid encrypted clipboard event')
  return { type: 'upsert', item: validateStoredClip(raw.item) }
}

function validateSnapshotRecord(value: unknown, device: string, prefix: string): SnapshotRecord {
  const rec = value as Partial<SnapshotRecord> | undefined
  if (
    !rec ||
    typeof rec !== 'object' ||
    typeof rec.path !== 'string' ||
    versionedSnapshotInfo(rec.path, prefix)?.device !== device ||
    !Number.isSafeInteger(rec.createdAt) ||
    rec.createdAt! < 0 ||
    (rec.retiredAt !== undefined && (!Number.isSafeInteger(rec.retiredAt) || rec.retiredAt < 0))
  ) {
    throw new Error('Invalid encrypted device manifest snapshot record')
  }
  return {
    path: rec.path,
    createdAt: rec.createdAt!,
    ...(rec.retiredAt !== undefined ? { retiredAt: rec.retiredAt } : {}),
  }
}

export function validateManifest(data: unknown, device: string, prefix: string): DeviceManifest {
  const raw = data as Partial<DeviceManifest> | undefined
  if (
    !raw ||
    typeof raw !== 'object' ||
    raw.version !== 2 ||
    raw.deviceId !== device ||
    !Array.isArray(raw.activeShards) ||
    !Number.isSafeInteger(raw.updatedAt) ||
    raw.updatedAt! < 0
  ) {
    throw new Error('Invalid encrypted device manifest')
  }
  const activeShards: string[] = []
  const seen = new Set<string>()
  for (const shard of raw.activeShards) {
    if (typeof shard !== 'string' || shardDevice(shard, prefix) !== device) {
      throw new Error('Encrypted device manifest identity mismatch')
    }
    if (!seen.has(shard)) {
      seen.add(shard)
      activeShards.push(shard)
    }
  }
  const snapshot = raw.snapshot === undefined ? undefined : validateSnapshotRecord(raw.snapshot, device, prefix)
  let coveredShards: CoveredShardRecord[] | undefined
  if (raw.coveredShards !== undefined) {
    if (!Array.isArray(raw.coveredShards)) throw new Error('Invalid encrypted device manifest coveredShards')
    coveredShards = raw.coveredShards.map((entry) => {
      const rec = entry as Partial<CoveredShardRecord> | undefined
      if (
        !rec ||
        typeof rec !== 'object' ||
        typeof rec.path !== 'string' ||
        shardDevice(rec.path, prefix) !== device ||
        !Number.isSafeInteger(rec.coveredAt) ||
        rec.coveredAt! < 0 ||
        (rec.coveredSeq !== undefined && (!Number.isSafeInteger(rec.coveredSeq) || rec.coveredSeq < 0))
      ) {
        throw new Error('Invalid encrypted device manifest coveredShard record')
      }
      return {
        path: rec.path,
        coveredAt: rec.coveredAt!,
        ...(rec.coveredSeq !== undefined ? { coveredSeq: rec.coveredSeq } : {}),
      }
    })
  }
  let retiredSnapshots: SnapshotRecord[] | undefined
  if (raw.retiredSnapshots !== undefined) {
    if (!Array.isArray(raw.retiredSnapshots)) throw new Error('Invalid encrypted device manifest retiredSnapshots')
    retiredSnapshots = raw.retiredSnapshots.map((entry) => validateSnapshotRecord(entry, device, prefix))
  }
  if (
    raw.gcCoveredThroughSeq !== undefined &&
    (!Number.isSafeInteger(raw.gcCoveredThroughSeq) || raw.gcCoveredThroughSeq < 0)
  ) {
    throw new Error('Invalid encrypted device manifest gcCoveredThroughSeq')
  }
  return {
    version: 2,
    deviceId: device,
    ...(snapshot ? { snapshot } : {}),
    activeShards,
    ...(coveredShards?.length ? { coveredShards } : {}),
    ...(retiredSnapshots?.length ? { retiredSnapshots } : {}),
    ...(raw.gcCoveredThroughSeq !== undefined && raw.gcCoveredThroughSeq > 0
      ? { gcCoveredThroughSeq: raw.gcCoveredThroughSeq }
      : {}),
    updatedAt: raw.updatedAt!,
  }
}

export function validateSnapshot(data: unknown, device: string, prefix: string): DeviceSnapshot {
  const raw = data as Partial<DeviceSnapshot> | undefined
  if (!raw || typeof raw !== 'object' || raw.version !== 1 || !Array.isArray(raw.events) || !Array.isArray(raw.covered)) {
    throw new Error('Invalid encrypted device snapshot')
  }
  const events = ordinaryEvents(raw.events)
  if (
    events.some((ev) => eventRevision(ev).deviceId !== device) ||
    raw.covered.some((shard) => typeof shard !== 'string' || shardDevice(shard, prefix) !== device)
  ) {
    throw new Error('Encrypted device snapshot identity mismatch')
  }
  return { version: 1, events, covered: raw.covered as string[] }
}

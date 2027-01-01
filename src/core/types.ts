export type ClipKind = 'text' | 'image' | 'files'

export interface ClipFile {
  path: string
  name: string
  isDirectory?: boolean
}

export type ClipContent =
  | { kind: 'text'; text: string }
  | { kind: 'image'; dataUrl: string }
  | { kind: 'files'; files: ClipFile[] }

export interface Revision {
  at: number
  deviceId: string
  seq: number
}

export type Payload =
  | { type: 'inline'; content: ClipContent }
  | { type: 'blob'; hash: string; encrypted: false }

export interface StoredClip {
  id: string
  kind: ClipKind
  revision: Revision
  payload: Payload
  createdAt: number
  updatedAt: number
  byteSize: number
  pinned: boolean
  favorite: boolean
  preview: string
  tags: string[]
  remark?: string
  sensitive: false
  sourceApp?: string
  unmarkedFrom?: string
  contentHash?: string
}

export type StorageEvent =
  | { type: 'upsert'; item: StoredClip }
  | { type: 'delete'; id: string; revision: Revision }

export interface SnapshotRecord {
  path: string
  createdAt: number
  retiredAt?: number
}

export interface CoveredShardRecord {
  path: string
  coveredAt: number
  coveredSeq?: number
}

export interface DeviceManifest {
  version: 2
  deviceId: string
  snapshot?: SnapshotRecord
  activeShards: string[]
  coveredShards?: CoveredShardRecord[]
  retiredSnapshots?: SnapshotRecord[]
  gcCoveredThroughSeq?: number
  updatedAt: number
}

export interface DeviceSnapshot {
  version: 1
  events: StorageEvent[]
  covered: string[]
}

export interface RemoteObject {
  key: string
  size?: number
  etag?: string
  lastModified?: string
}

export interface WebDavConfig {
  type: 'webdav'
  endpoint: string
  username?: string
  password?: string
}

export interface MobileSyncConfig {
  endpoint: string
  prefix: string
  username: string
  password: string
  passphrase: string
}

export interface RemoteStore {
  testConnection(): Promise<void>
  list(prefix: string): Promise<RemoteObject[]>
  get(key: string): Promise<Uint8Array | null>
  ensureDir?(key: string, verified?: Set<string>): Promise<void>
  put?(key: string, bytes: Uint8Array): Promise<void>
  putIfAbsent?(key: string, bytes: Uint8Array): Promise<boolean>
}

export interface CryptoProvider {
  openVault(passphrase: string, vaultJson: string): Promise<{ keyBase64: string; saltBase64: string }>
  decryptRemoteJson(remotePath: string, keyBase64: string, envelope: Uint8Array, maxBytes: number): Promise<string>
  decryptRemoteBytes(remotePath: string, keyBase64: string, envelope: Uint8Array): Promise<Uint8Array>
  encryptRemoteJson?(remotePath: string, keyBase64: string, jsonUtf8: string): Promise<Uint8Array>
  encryptRemoteBytes?(remotePath: string, keyBase64: string, plainBytes: Uint8Array): Promise<Uint8Array>
  blobRemotePath(prefix: string, keyBase64: string, plainHash: string): Promise<string>
  sha256Hex(bytes: Uint8Array): Promise<string>
}

export interface BlobCache {
  read(hash: string): Promise<string | null>
  write(hash: string, plainUtf8: string): Promise<void>
}

export type ClipFilter = 'all' | 'text' | 'image' | 'fav'

export interface ClipQueryOptions {
  keyword?: string
  filter?: ClipFilter
  limit?: number
  offset?: number
}

export interface SyncStatus {
  state: 'unconfigured' | 'idle' | 'syncing' | 'error'
  lastSyncedAt?: number
  error?: string
  detail?: string
}

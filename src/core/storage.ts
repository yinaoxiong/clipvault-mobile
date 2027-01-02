import { compareRevision } from './protocol'
import type { ClipContent, ClipQueryOptions, Revision, StorageEvent, StoredClip } from './types'

export type SqlParam = string | number | null

export interface SqlDriver {
  exec(sql: string): void
  run(sql: string, params?: SqlParam[]): void
  get<T extends Record<string, unknown>>(sql: string, params?: SqlParam[]): T | undefined
  all<T extends Record<string, unknown>>(sql: string, params?: SqlParam[]): T[]
  withTransaction<T>(fn: () => T): T
}

export interface PeerCursor {
  peerDeviceId: string
  manifestFp?: string
  loadedSnapshotPath?: string
  snapSeq: number
  seqWatermark: number
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  favorite INTEGER NOT NULL DEFAULT 0,
  tags_json TEXT NOT NULL DEFAULT '[]',
  remark TEXT,
  byte_size INTEGER NOT NULL DEFAULT 0,
  preview TEXT NOT NULL DEFAULT '',
  source_app TEXT,
  rev_at INTEGER NOT NULL,
  rev_device TEXT NOT NULL,
  rev_seq INTEGER NOT NULL,
  payload_type TEXT NOT NULL,
  inline_json TEXT,
  blob_hash TEXT,
  unmarked_from TEXT,
  content_hash TEXT,
  searchable TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_items_order ON items(pinned DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_kind ON items(kind, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_fav ON items(favorite, updated_at DESC);

CREATE TABLE IF NOT EXISTS tombstones (
  id TEXT PRIMARY KEY NOT NULL,
  rev_at INTEGER NOT NULL,
  rev_device TEXT NOT NULL,
  rev_seq INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS peer_cursors (
  peer_device_id TEXT PRIMARY KEY NOT NULL,
  manifest_fp TEXT,
  loaded_snapshot_path TEXT,
  snap_seq INTEGER NOT NULL DEFAULT 0,
  seq_watermark INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS seen_shards (
  shard_path TEXT PRIMARY KEY NOT NULL,
  peer_device_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_seen_shards_peer ON seen_shards(peer_device_id);

CREATE TABLE IF NOT EXISTS sync_meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);
`

function buildSearchable(item: StoredClip): string {
  const parts: string[] = [item.preview]
  if (item.payload.type === 'inline') {
    if (item.payload.content.kind === 'text') parts.push(item.payload.content.text.slice(0, 4096))
    else if (item.payload.content.kind === 'files') {
      for (const f of item.payload.content.files) parts.push(`${f.name} ${f.path}`)
    }
  }
  if (item.tags.length) parts.push(item.tags.join(' '))
  if (item.remark) parts.push(item.remark)
  if (item.sourceApp) parts.push(item.sourceApp)
  return parts.join(' ').toLowerCase()
}

function rowToClip(row: Record<string, unknown>): StoredClip {
  const payloadType = String(row.payload_type)
  const payload =
    payloadType === 'blob'
      ? { type: 'blob' as const, hash: String(row.blob_hash), encrypted: false as const }
      : { type: 'inline' as const, content: JSON.parse(String(row.inline_json)) as ClipContent }
  return {
    id: String(row.id),
    kind: String(row.kind) as StoredClip['kind'],
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    pinned: Number(row.pinned) === 1,
    favorite: Number(row.favorite) === 1,
    tags: JSON.parse(String(row.tags_json || '[]')) as string[],
    ...(row.remark != null ? { remark: String(row.remark) } : {}),
    byteSize: Number(row.byte_size),
    preview: String(row.preview),
    sensitive: false,
    ...(row.source_app != null ? { sourceApp: String(row.source_app) } : {}),
    ...(row.unmarked_from != null ? { unmarkedFrom: String(row.unmarked_from) } : {}),
    ...(row.content_hash != null ? { contentHash: String(row.content_hash) } : {}),
    revision: {
      at: Number(row.rev_at),
      deviceId: String(row.rev_device),
      seq: Number(row.rev_seq),
    },
    payload,
  }
}

export class MobileClipboardStore {
  constructor(private readonly db: SqlDriver) {
    const version = db.get<{ user_version: number }>('PRAGMA user_version')?.user_version
    if (version === 1) return
    if (version !== 0) throw new Error('Unsupported clipboard database version: ' + version)
    // Fresh installs and unversioned v0.2.0 databases share this idempotent migration.
    db.withTransaction(() => {
      db.exec(SCHEMA_SQL)
      db.exec('PRAGMA user_version = 1')
    })
  }

  private existingRevision(id: string): { kind: 'item' | 'tombstone'; rev: Revision } | undefined {
    const itemRow = this.db.get<Record<string, unknown>>(
      'SELECT rev_at, rev_device, rev_seq FROM items WHERE id = ?',
      [id],
    )
    if (itemRow) {
      return {
        kind: 'item',
        rev: {
          at: Number(itemRow.rev_at),
          deviceId: String(itemRow.rev_device),
          seq: Number(itemRow.rev_seq),
        },
      }
    }
    const tombRow = this.db.get<Record<string, unknown>>(
      'SELECT rev_at, rev_device, rev_seq FROM tombstones WHERE id = ?',
      [id],
    )
    if (tombRow) {
      return {
        kind: 'tombstone',
        rev: {
          at: Number(tombRow.rev_at),
          deviceId: String(tombRow.rev_device),
          seq: Number(tombRow.rev_seq),
        },
      }
    }
    return undefined
  }

  applyRemoteEvents(events: StorageEvent[]): boolean {
    if (!events.length) return false
    let changed = false
    this.db.withTransaction(() => {
      for (const ev of events) {
        if (ev.type === 'delete') {
          const prev = this.existingRevision(ev.id)
          const cmp = prev ? compareRevision(ev.revision, prev.rev) : 1
          // Delete wins on exact revision tie (matching desktop mergeInto & applyRemote).
          if (cmp > 0 || (cmp === 0 && prev?.kind === 'item')) {
            this.db.run('DELETE FROM items WHERE id = ?', [ev.id])
            this.db.run(
              `INSERT INTO tombstones (id, rev_at, rev_device, rev_seq)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 rev_at = excluded.rev_at,
                 rev_device = excluded.rev_device,
                 rev_seq = excluded.rev_seq`,
              [ev.id, ev.revision.at, ev.revision.deviceId, ev.revision.seq],
            )
            changed = true
          }
        } else {
          const item = ev.item
          const prev = this.existingRevision(item.id)
          const cmp = prev ? compareRevision(item.revision, prev.rev) : 1
          if (cmp > 0) {
            this.db.run('DELETE FROM tombstones WHERE id = ?', [item.id])
            this.db.run(
              `INSERT INTO items (
                id, kind, created_at, updated_at, pinned, favorite, tags_json, remark,
                byte_size, preview, source_app, rev_at, rev_device, rev_seq,
                payload_type, inline_json, blob_hash, unmarked_from, content_hash, searchable
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                kind = excluded.kind,
                created_at = excluded.created_at,
                updated_at = excluded.updated_at,
                pinned = excluded.pinned,
                favorite = excluded.favorite,
                tags_json = excluded.tags_json,
                remark = excluded.remark,
                byte_size = excluded.byte_size,
                preview = excluded.preview,
                source_app = excluded.source_app,
                rev_at = excluded.rev_at,
                rev_device = excluded.rev_device,
                rev_seq = excluded.rev_seq,
                payload_type = excluded.payload_type,
                inline_json = excluded.inline_json,
                blob_hash = excluded.blob_hash,
                unmarked_from = excluded.unmarked_from,
                content_hash = excluded.content_hash,
                searchable = excluded.searchable`,
              [
                item.id,
                item.kind,
                item.createdAt,
                item.updatedAt,
                item.pinned ? 1 : 0,
                item.favorite ? 1 : 0,
                JSON.stringify(item.tags),
                item.remark ?? null,
                item.byteSize,
                item.preview,
                item.sourceApp ?? null,
                item.revision.at,
                item.revision.deviceId,
                item.revision.seq,
                item.payload.type,
                item.payload.type === 'inline' ? JSON.stringify(item.payload.content) : null,
                item.payload.type === 'blob' ? item.payload.hash : null,
                item.unmarkedFrom ?? null,
                item.contentHash ?? null,
                buildSearchable(item),
              ],
            )
            changed = true
          }
        }
      }
    })
    return changed
  }

  applyOutboxClips(clips: StoredClip[]): boolean {
    return this.applyRemoteEvents(clips.map((item) => ({ type: 'upsert' as const, item })))
  }

  queryItems(options: ClipQueryOptions = {}): { items: StoredClip[]; total: number } {
    const where: string[] = []
    const params: SqlParam[] = []

    if (options.filter === 'fav') {
      where.push('favorite = 1')
    } else if (options.filter === 'text' || options.filter === 'image') {
      where.push('kind = ?')
      params.push(options.filter)
    }

    const kw = options.keyword?.trim().toLowerCase()
    if (kw) {
      const escaped = kw.replace(/[\\%_]/g, '\\$&')
      where.push("searchable LIKE ? ESCAPE '\\'")
      params.push(`%${escaped}%`)
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const totalRow = this.db.get<Record<string, unknown>>(
      `SELECT COUNT(*) AS cnt FROM items ${whereSql}`,
      params,
    )
    const total = Number(totalRow?.cnt ?? 0)
    const limit = Math.max(1, Math.min(500, options.limit ?? 100))
    const offset = Math.max(0, options.offset ?? 0)

    const rows = this.db.all<Record<string, unknown>>(
      `SELECT * FROM items ${whereSql} ORDER BY pinned DESC, updated_at DESC, id ASC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    )
    return { items: rows.map(rowToClip), total }
  }

  getItem(id: string): StoredClip | undefined {
    const row = this.db.get<Record<string, unknown>>('SELECT * FROM items WHERE id = ?', [id])
    return row ? rowToClip(row) : undefined
  }

  countAll(): number {
    const row = this.db.get<Record<string, unknown>>('SELECT COUNT(*) AS cnt FROM items')
    return Number(row?.cnt ?? 0)
  }

  getMeta(key: string): string | undefined {
    const row = this.db.get<Record<string, unknown>>('SELECT value FROM sync_meta WHERE key = ?', [key])
    return row?.value != null ? String(row.value) : undefined
  }

  setMeta(key: string, value: string): void {
    this.db.run(
      'INSERT INTO sync_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [key, value],
    )
  }

  listPeerCursors(): Map<string, PeerCursor> {
    const rows = this.db.all<Record<string, unknown>>('SELECT * FROM peer_cursors')
    const map = new Map<string, PeerCursor>()
    for (const r of rows) {
      const peerDeviceId = String(r.peer_device_id)
      map.set(peerDeviceId, {
        peerDeviceId,
        manifestFp: r.manifest_fp != null ? String(r.manifest_fp) : undefined,
        loadedSnapshotPath: r.loaded_snapshot_path != null ? String(r.loaded_snapshot_path) : undefined,
        snapSeq: Number(r.snap_seq ?? 0),
        seqWatermark: Number(r.seq_watermark ?? 0),
      })
    }
    return map
  }

  savePeerCursor(cursor: PeerCursor): void {
    this.db.run(
      `INSERT INTO peer_cursors (peer_device_id, manifest_fp, loaded_snapshot_path, snap_seq, seq_watermark)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(peer_device_id) DO UPDATE SET
         manifest_fp = excluded.manifest_fp,
         loaded_snapshot_path = excluded.loaded_snapshot_path,
         snap_seq = excluded.snap_seq,
         seq_watermark = excluded.seq_watermark`,
      [
        cursor.peerDeviceId,
        cursor.manifestFp ?? null,
        cursor.loadedSnapshotPath ?? null,
        cursor.snapSeq,
        cursor.seqWatermark,
      ],
    )
  }

  deletePeerCursor(peerDeviceId: string): void {
    this.db.run('DELETE FROM peer_cursors WHERE peer_device_id = ?', [peerDeviceId])
    this.db.run('DELETE FROM seen_shards WHERE peer_device_id = ?', [peerDeviceId])
  }

  listSeenShards(): Set<string> {
    const rows = this.db.all<Record<string, unknown>>('SELECT shard_path FROM seen_shards')
    return new Set(rows.map((r) => String(r.shard_path)))
  }

  markSeenShards(entries: Array<{ shardPath: string; peerDeviceId: string }>): void {
    if (!entries.length) return
    this.db.withTransaction(() => {
      for (const { shardPath, peerDeviceId } of entries) {
        this.db.run(
          'INSERT OR IGNORE INTO seen_shards (shard_path, peer_device_id) VALUES (?, ?)',
          [shardPath, peerDeviceId],
        )
      }
    })
  }

  pruneSeenShardsForPeer(peerDeviceId: string, keep: ReadonlySet<string>): void {
    const rows = this.db.all<Record<string, unknown>>(
      'SELECT shard_path FROM seen_shards WHERE peer_device_id = ?',
      [peerDeviceId],
    )
    const toDelete = rows.map((r) => String(r.shard_path)).filter((p) => !keep.has(p))
    if (!toDelete.length) return
    this.db.withTransaction(() => {
      for (const shardPath of toDelete) {
        this.db.run('DELETE FROM seen_shards WHERE shard_path = ?', [shardPath])
      }
    })
  }

  resetSyncCursors(clearItems = false): void {
    this.db.withTransaction(() => {
      this.db.run('DELETE FROM peer_cursors')
      this.db.run('DELETE FROM seen_shards')
      this.db.run("DELETE FROM sync_meta WHERE key IN ('vault_salt', 'last_synced_at', 'target_key')")
      if (clearItems) {
        this.db.run('DELETE FROM items')
        this.db.run('DELETE FROM tombstones')
      }
    })
  }
}

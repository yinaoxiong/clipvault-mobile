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

-- Hidden template pages stay in `pages`. Lists filter them out. Do not rebuild `pages`.
ALTER TABLE pages ADD COLUMN is_template INTEGER NOT NULL DEFAULT 0 CHECK (is_template IN (0, 1));

-- No foreign keys. Purge and block replace delete these rows in the same batch as the page or block.
CREATE TABLE page_links (
  user_id TEXT NOT NULL,
  source_page_id TEXT NOT NULL,
  source_block_id TEXT NOT NULL,
  target_page_id TEXT NOT NULL,
  PRIMARY KEY (user_id, source_block_id, target_page_id)
);

CREATE INDEX page_links_target ON page_links (user_id, target_page_id, source_page_id);

CREATE TABLE page_snapshots (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('auto', 'manual')),
  content_hash TEXT NOT NULL,
  PRIMARY KEY (user_id, id)
);

CREATE INDEX page_snapshots_page ON page_snapshots (user_id, page_id, created_at, id);

CREATE TABLE page_snapshot_blocks (
  user_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  block_id TEXT NOT NULL,
  parent_block_id TEXT,
  sort_key TEXT NOT NULL,
  type TEXT NOT NULL,
  content_json TEXT NOT NULL,
  PRIMARY KEY (user_id, snapshot_id, block_id)
);

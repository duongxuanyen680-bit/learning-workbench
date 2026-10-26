-- Snapshot rows gain the page title and icon they were taken with.
-- NULL title means a snapshot from before this column. Restore leaves the live title and icon alone.
ALTER TABLE page_snapshots ADD COLUMN title TEXT;
ALTER TABLE page_snapshots ADD COLUMN icon TEXT;

-- One hash per page. Concurrent saves of the same content collapse to the row that already exists.
CREATE TABLE page_snapshot_dedupe (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  PRIMARY KEY (user_id, id)
);

INSERT INTO page_snapshot_dedupe (user_id, id)
SELECT doomed.user_id, doomed.id
FROM page_snapshots AS doomed
WHERE EXISTS (
  SELECT 1
  FROM page_snapshots AS keeper
  WHERE keeper.user_id = doomed.user_id
    AND keeper.page_id = doomed.page_id
    AND keeper.content_hash = doomed.content_hash
    AND keeper.rowid < doomed.rowid
);

DELETE FROM page_snapshot_blocks
WHERE EXISTS (
  SELECT 1
  FROM page_snapshot_dedupe AS doomed
  WHERE doomed.user_id = page_snapshot_blocks.user_id
    AND doomed.id = page_snapshot_blocks.snapshot_id
);

DELETE FROM page_snapshots
WHERE EXISTS (
  SELECT 1
  FROM page_snapshot_dedupe AS doomed
  WHERE doomed.user_id = page_snapshots.user_id
    AND doomed.id = page_snapshots.id
);

DROP TABLE page_snapshot_dedupe;

CREATE UNIQUE INDEX page_snapshots_content ON page_snapshots (user_id, page_id, content_hash);

-- Plain pages (no database_id) do not collide on the row create-key index, because NULL database_id values are distinct.
-- This index makes a repeated Idempotency-Key return the same page or template.
ALTER TABLE pages ADD COLUMN origin_page_id TEXT;

CREATE UNIQUE INDEX pages_plain_create_key
  ON pages (user_id, create_key)
  WHERE create_key IS NOT NULL AND deleted_at IS NULL AND database_id IS NULL;

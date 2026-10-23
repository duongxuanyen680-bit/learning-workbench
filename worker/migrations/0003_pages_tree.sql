-- SQLite ALTER cannot add a CHECK that mentions other columns, so the
-- live/trash pairing (deleted_at and trashed_root both set or both null)
-- is enforced by the writes, not by a table constraint.
-- trashed_root stores the id of the page that started that trash operation.
-- It equals id on the deletion root and is null while the page is live.

ALTER TABLE pages ADD COLUMN title TEXT NOT NULL DEFAULT '';
ALTER TABLE pages ADD COLUMN icon TEXT;
ALTER TABLE pages ADD COLUMN cover TEXT;
ALTER TABLE pages ADD COLUMN database_id TEXT;
ALTER TABLE pages ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0 CHECK (is_favorite IN (0, 1));
ALTER TABLE pages ADD COLUMN favorite_sort_key TEXT;
ALTER TABLE pages ADD COLUMN deleted_at INTEGER;
ALTER TABLE pages ADD COLUMN trashed_root TEXT;
ALTER TABLE pages ADD COLUMN sort_key TEXT NOT NULL DEFAULT 'a0';
ALTER TABLE pages ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pages ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pages ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1);

CREATE INDEX pages_live_tree ON pages (user_id, parent_id, sort_key, id) WHERE deleted_at IS NULL;
CREATE INDEX pages_favorite_order ON pages (user_id, favorite_sort_key, id) WHERE is_favorite = 1 AND deleted_at IS NULL;
CREATE INDEX pages_trash_roots ON pages (user_id, deleted_at, id) WHERE deleted_at IS NOT NULL AND trashed_root = id;
CREATE INDEX pages_trashed ON pages (user_id, trashed_root) WHERE trashed_root IS NOT NULL;
CREATE INDEX pages_expired ON pages (deleted_at) WHERE deleted_at IS NOT NULL;

ALTER TABLE blocks ADD COLUMN parent_block_id TEXT;
ALTER TABLE blocks ADD COLUMN sort_key TEXT NOT NULL DEFAULT 'a0';
ALTER TABLE blocks ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE blocks ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1);

ALTER TABLE files ADD COLUMN name TEXT;
ALTER TABLE files ADD COLUMN page_id TEXT;
ALTER TABLE files ADD COLUMN created_at INTEGER;

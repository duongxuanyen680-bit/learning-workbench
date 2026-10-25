-- Blocks use the same 30-day trash as pages. Both columns stay null, or both are set.
-- SQLite cannot add a CHECK that pairs them in ALTER TABLE.
ALTER TABLE blocks ADD COLUMN deleted_at INTEGER;
ALTER TABLE blocks ADD COLUMN trashed_root TEXT;

CREATE INDEX blocks_live_page ON blocks (user_id, page_id, sort_key, id) WHERE deleted_at IS NULL;
CREATE INDEX blocks_trash_roots ON blocks (user_id, deleted_at, id) WHERE deleted_at IS NOT NULL AND trashed_root = id;
CREATE INDEX blocks_trashed ON blocks (user_id, trashed_root) WHERE trashed_root IS NOT NULL;
CREATE INDEX blocks_expired ON blocks (deleted_at) WHERE deleted_at IS NOT NULL;

-- Set only when an inline database block's delete trashes its rows.
ALTER TABLE pages ADD COLUMN trash_block_id TEXT;

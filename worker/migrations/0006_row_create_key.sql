ALTER TABLE pages ADD COLUMN create_key TEXT;

-- One live row per user, database, and idempotency key. NULL keys stay unlimited.
CREATE UNIQUE INDEX pages_row_create_key
  ON pages (user_id, database_id, create_key)
  WHERE create_key IS NOT NULL AND deleted_at IS NULL;

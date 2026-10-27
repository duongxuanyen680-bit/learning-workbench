-- Hard-deleted pages leave the pages table, so the changes feed would otherwise drop their ids.
CREATE TABLE page_deletions (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, id)
);

CREATE INDEX page_deletions_feed ON page_deletions (user_id, updated_at, id);

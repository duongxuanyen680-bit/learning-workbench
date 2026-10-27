-- Logs stay after a purge, so item_id is not a foreign key.
-- Undo is the only delete, and it removes that one log row.
CREATE TABLE review_libraries (
  user_id TEXT NOT NULL PRIMARY KEY,
  ladder_json TEXT NOT NULL,
  daily_cap INTEGER NOT NULL CHECK (daily_cap >= 1 AND daily_cap <= 500),
  FOREIGN KEY (user_id) REFERENCES users (id)
);

CREATE TABLE review_items (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('mistake', 'card')),
  interval_days INTEGER NOT NULL CHECK (interval_days >= 1),
  due_on TEXT,
  status TEXT NOT NULL CHECK (status IN ('learning', 'mastered')),
  source TEXT,
  subject_id TEXT,
  created_on TEXT NOT NULL,
  trashed_at INTEGER,
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id) REFERENCES users (id),
  CHECK (
    (status = 'learning' AND due_on IS NOT NULL)
    OR (status = 'mastered' AND due_on IS NULL)
  )
);

CREATE TABLE review_logs (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  subject_id TEXT,
  created_at INTEGER NOT NULL,
  taipei_on TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('remember', 'forgot')),
  interval_before INTEGER NOT NULL,
  interval_after INTEGER NOT NULL,
  status_before TEXT NOT NULL CHECK (status_before IN ('learning', 'mastered')),
  due_before TEXT NOT NULL,
  due_after TEXT,
  cause_key TEXT CHECK (cause_key IS NULL OR cause_key IN ('forgot', 'confused', 'incomplete', 'other')),
  session_id TEXT NOT NULL,
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id) REFERENCES users (id),
  CHECK (result = 'forgot' OR cause_key IS NULL)
);

CREATE TABLE review_sessions (
  user_id TEXT NOT NULL PRIMARY KEY,
  id TEXT NOT NULL,
  last_log_id TEXT,
  FOREIGN KEY (user_id) REFERENCES users (id)
);

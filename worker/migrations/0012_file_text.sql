-- PDF text state only. The words themselves stay in search_docs.
CREATE TABLE file_text (
  user_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'done', 'scanned', 'failed')),
  char_count INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, file_id)
);

ALTER TABLE files ADD COLUMN expires_at INTEGER;
ALTER TABLE files ADD COLUMN updated_at INTEGER;

CREATE INDEX files_user_status ON files (user_id, status);

CREATE TABLE search_docs (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('page', 'block', 'file')),
  doc_id TEXT NOT NULL,
  page_id TEXT,
  text TEXT NOT NULL,
  PRIMARY KEY (user_id, kind, doc_id)
);

CREATE INDEX search_docs_page ON search_docs (user_id, page_id);

CREATE VIRTUAL TABLE search_fts USING fts5(
  text,
  content='search_docs',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER search_docs_ai AFTER INSERT ON search_docs BEGIN
  INSERT INTO search_fts(rowid, text) VALUES (new.rowid, new.text);
END;

CREATE TRIGGER search_docs_ad AFTER DELETE ON search_docs BEGIN
  INSERT INTO search_fts(search_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;

CREATE TRIGGER search_docs_au AFTER UPDATE ON search_docs BEGIN
  INSERT INTO search_fts(search_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO search_fts(rowid, text) VALUES (new.rowid, new.text);
END;

INSERT INTO search_docs (user_id, kind, doc_id, page_id, text)
SELECT user_id, 'page', id, id, title
FROM pages
WHERE deleted_at IS NULL AND title <> '';

INSERT INTO search_docs (user_id, kind, doc_id, page_id, text)
SELECT user_id, 'file', id, page_id, name
FROM files
WHERE status = 'ready' AND name IS NOT NULL AND name <> ''
  AND (
    page_id IS NULL
    OR EXISTS (
      SELECT 1 FROM pages
      WHERE pages.user_id = files.user_id AND pages.id = files.page_id AND pages.deleted_at IS NULL
    )
  );

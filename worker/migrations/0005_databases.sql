ALTER TABLE databases ADD COLUMN page_id TEXT;
ALTER TABLE databases ADD COLUMN placement TEXT CHECK (placement IS NULL OR placement IN ('page', 'inline'));

CREATE TABLE database_properties (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  database_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN (
    'text', 'number', 'select', 'multi_select', 'status', 'date', 'checkbox',
    'url', 'email', 'phone', 'file', 'created_time', 'edited_time'
  )),
  name TEXT NOT NULL,
  config_json TEXT NOT NULL,
  sort_key TEXT NOT NULL,
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id) REFERENCES users (id),
  FOREIGN KEY (user_id, database_id) REFERENCES databases (user_id, id)
);

CREATE INDEX database_properties_order ON database_properties (user_id, database_id, sort_key, id);

CREATE TABLE page_properties (
  user_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  property_id TEXT NOT NULL,
  value_json TEXT NOT NULL,
  PRIMARY KEY (user_id, page_id, property_id),
  FOREIGN KEY (user_id) REFERENCES users (id),
  FOREIGN KEY (user_id, property_id) REFERENCES database_properties (user_id, id)
);

CREATE INDEX pages_database_rows ON pages (user_id, database_id, id) WHERE deleted_at IS NULL AND database_id IS NOT NULL;

-- D1 rejects TEMP tables. This holds doomed page ids inside the purge batch
-- so parent links can be cleared after the set is captured.
CREATE TABLE purge_pages (
  token TEXT NOT NULL,
  id TEXT NOT NULL,
  PRIMARY KEY (token, id)
);

-- One full-page database per page. NULL placement and inline stay out of this index.
CREATE UNIQUE INDEX databases_page_host ON databases (user_id, page_id) WHERE placement = 'page';

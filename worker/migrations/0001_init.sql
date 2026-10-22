CREATE TABLE users (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

INSERT INTO users (id, created_at) VALUES ('usr_default', 0);

CREATE TABLE user_modules (
  user_id TEXT NOT NULL,
  module_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('installed', 'enabled', 'disabled')),
  schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
  PRIMARY KEY (user_id, module_id),
  FOREIGN KEY (user_id) REFERENCES users (id)
);

CREATE TABLE module_records (
  user_id TEXT NOT NULL,
  module_id TEXT NOT NULL,
  id TEXT NOT NULL,
  schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
  body_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, module_id, id),
  FOREIGN KEY (user_id) REFERENCES users (id)
);

CREATE TABLE files (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  byte_count INTEGER NOT NULL CHECK (byte_count >= 0),
  content_type TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  status TEXT NOT NULL,
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id) REFERENCES users (id)
);

CREATE TABLE dashboard_layout (
  user_id TEXT NOT NULL,
  card_id TEXT NOT NULL,
  module_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  PRIMARY KEY (user_id, card_id),
  FOREIGN KEY (user_id) REFERENCES users (id)
);

CREATE TABLE pages (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  parent_id TEXT,
  position INTEGER NOT NULL CHECK (position >= 0),
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id) REFERENCES users (id),
  FOREIGN KEY (user_id, parent_id) REFERENCES pages (user_id, id)
);

CREATE INDEX pages_order ON pages (user_id, position, id);

CREATE TABLE blocks (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  type TEXT NOT NULL,
  content_json TEXT NOT NULL,
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id) REFERENCES users (id),
  FOREIGN KEY (user_id, page_id) REFERENCES pages (user_id, id)
);

CREATE INDEX blocks_order ON blocks (user_id, page_id, position, id);

CREATE TABLE databases (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id) REFERENCES users (id)
);

CREATE TABLE database_views (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  database_id TEXT NOT NULL,
  type TEXT NOT NULL,
  config_json TEXT NOT NULL,
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id) REFERENCES users (id),
  FOREIGN KEY (user_id, database_id) REFERENCES databases (user_id, id)
);

CREATE INDEX database_views_order ON database_views (user_id, database_id, id);

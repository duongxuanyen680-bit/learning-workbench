-- The row keys csv:<key>:<index> cannot tell a longer replay from a finished import.
-- This row is the whole request. A different body hash is rejected before any new row is inserted.
CREATE TABLE csv_imports (
  user_id TEXT NOT NULL,
  database_id TEXT NOT NULL,
  create_key TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  PRIMARY KEY (user_id, database_id, create_key)
);

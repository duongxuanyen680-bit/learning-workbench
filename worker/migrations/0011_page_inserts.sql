-- One insert per idempotency key. Replaying the key returns these block ids and does not insert again.
CREATE TABLE page_inserts (
  user_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  create_key TEXT NOT NULL,
  block_ids_json TEXT NOT NULL,
  PRIMARY KEY (user_id, create_key)
);

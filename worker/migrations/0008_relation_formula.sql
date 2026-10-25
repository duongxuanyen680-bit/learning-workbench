-- SQLite cannot alter a CHECK list. Rebuild the property tables so
-- relation, rollup, and formula are real types. Values stay in page_properties.
CREATE TABLE database_properties_next (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  database_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN (
    'text', 'number', 'select', 'multi_select', 'status', 'date', 'checkbox',
    'url', 'email', 'phone', 'file', 'created_time', 'edited_time',
    'relation', 'rollup', 'formula'
  )),
  name TEXT NOT NULL,
  config_json TEXT NOT NULL,
  sort_key TEXT NOT NULL,
  PRIMARY KEY (user_id, id),
  FOREIGN KEY (user_id) REFERENCES users (id),
  FOREIGN KEY (user_id, database_id) REFERENCES databases (user_id, id)
);

INSERT INTO database_properties_next (user_id, id, database_id, type, name, config_json, sort_key)
SELECT user_id, id, database_id, type, name, config_json, sort_key
FROM database_properties;

CREATE TABLE page_properties_next (
  user_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  property_id TEXT NOT NULL,
  value_json TEXT NOT NULL,
  PRIMARY KEY (user_id, page_id, property_id),
  FOREIGN KEY (user_id) REFERENCES users (id),
  FOREIGN KEY (user_id, property_id) REFERENCES database_properties_next (user_id, id)
);

INSERT INTO page_properties_next (user_id, page_id, property_id, value_json)
SELECT user_id, page_id, property_id, value_json
FROM page_properties;

DROP TABLE page_properties;
DROP TABLE database_properties;

ALTER TABLE database_properties_next RENAME TO database_properties;
ALTER TABLE page_properties_next RENAME TO page_properties;

CREATE INDEX database_properties_order ON database_properties (user_id, database_id, sort_key, id);

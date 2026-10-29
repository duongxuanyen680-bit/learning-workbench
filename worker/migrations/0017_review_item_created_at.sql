ALTER TABLE review_items ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;

UPDATE review_items
SET created_at = CAST(strftime('%s', created_on) AS INTEGER) * 1000 - 28800000
WHERE created_at = 0;

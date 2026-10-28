ALTER TABLE users ADD COLUMN next_subject_color_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN goal_name TEXT;
ALTER TABLE users ADD COLUMN goal_on TEXT;

CREATE TRIGGER users_goal_insert
BEFORE INSERT ON users
FOR EACH ROW
WHEN (NEW.goal_name IS NULL) != (NEW.goal_on IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'goal fields must both be set or both be empty');
END;

CREATE TRIGGER users_goal_update
BEFORE UPDATE OF goal_name, goal_on ON users
FOR EACH ROW
WHEN (NEW.goal_name IS NULL) != (NEW.goal_on IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'goal fields must both be set or both be empty');
END;

CREATE TABLE review_subjects (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  color_seq INTEGER,
  color TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, id),
  UNIQUE (user_id, name_key),
  FOREIGN KEY (user_id) REFERENCES users (id),
  CHECK (color IS NULL OR color IN ('brown', 'red', 'orange', 'yellow', 'green', 'blue', 'gray')),
  CHECK (color_seq IS NULL OR color_seq >= 0)
);

CREATE TABLE review_subject_migration_report (
  dangling_items INTEGER NOT NULL,
  dangling_logs INTEGER NOT NULL
);

INSERT INTO review_subject_migration_report (dangling_items, dangling_logs)
SELECT
  (
    SELECT COUNT(*) FROM review_items
    WHERE subject_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM review_subjects
        WHERE review_subjects.user_id = review_items.user_id
          AND review_subjects.id = review_items.subject_id
      )
  ),
  (
    SELECT COUNT(*) FROM review_logs
    WHERE subject_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM review_subjects
        WHERE review_subjects.user_id = review_logs.user_id
          AND review_subjects.id = review_logs.subject_id
      )
  );

-- backfill
CREATE TABLE subject_color_backfill (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (user_id, id)
);

INSERT INTO subject_color_backfill (user_id, id, seq)
SELECT user_id, id, ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY created_at, id) - 1
FROM review_subjects
WHERE color_seq IS NULL;

UPDATE review_subjects
SET color_seq = (
  SELECT seq FROM subject_color_backfill
  WHERE subject_color_backfill.user_id = review_subjects.user_id
    AND subject_color_backfill.id = review_subjects.id
)
WHERE color_seq IS NULL
  AND EXISTS (
    SELECT 1 FROM subject_color_backfill
    WHERE subject_color_backfill.user_id = review_subjects.user_id
      AND subject_color_backfill.id = review_subjects.id
  );

DROP TABLE subject_color_backfill;

UPDATE users
SET next_subject_color_seq = COALESCE(
  (SELECT MAX(color_seq) + 1 FROM review_subjects WHERE review_subjects.user_id = users.id),
  next_subject_color_seq
);
-- end backfill

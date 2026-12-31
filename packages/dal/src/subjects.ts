import { ValidationError, parseRowId, ConflictError, type UserId, type SubjectId, type StoredSubject, type SubjectList, type UserData } from "@workbench/domain";
import { asText, asInt, asTextOrNull, type Row } from "./rows";

async function subjectOwned(db: D1Database, userId: UserId, subjectId: SubjectId): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS ok FROM review_subjects WHERE user_id = ? AND id = ?")
    .bind(userId, subjectId)
    .first();
  return row !== null;
}

export async function requireOwnedSubject(db: D1Database, userId: UserId, subjectId: SubjectId | null): Promise<void> {
  if (subjectId === null || (await subjectOwned(db, userId, subjectId))) {
    return;
  }
  throw new ValidationError("Subject was not found", "subject_not_found");
}

function isNameTaken(error: unknown): boolean {
  return error instanceof Error && error.message.includes("UNIQUE");
}

async function readSubjects(db: D1Database, userId: UserId): Promise<SubjectList> {
  const listed = await db
    .prepare(
      `SELECT id, name, color_seq, color,
              (SELECT COUNT(*) FROM review_items
               WHERE review_items.user_id = review_subjects.user_id
                 AND review_items.subject_id = review_subjects.id) AS item_count
       FROM review_subjects
       WHERE user_id = ?
       ORDER BY color_seq ASC, created_at ASC, id ASC`,
    )
    .bind(userId)
    .all<Row>();
  const bare = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM review_items
       WHERE user_id = ?
         AND (
           subject_id IS NULL
           OR NOT EXISTS (
             SELECT 1 FROM review_subjects AS owned
             WHERE owned.user_id = review_items.user_id AND owned.id = review_items.subject_id
           )
         )`,
    )
    .bind(userId)
    .first<Row>();
  return {
    subjects: listed.results.map((row) => ({
      id: parseRowId(row.id),
      name: asText(row.name),
      colorSeq: asInt(row.color_seq),
      color: asTextOrNull(row.color),
      itemCount: asInt(row.item_count),
    })),
    uncategorizedCount: asInt(bare?.n ?? 0),
  };
}

async function subjectById(db: D1Database, userId: UserId, id: string): Promise<StoredSubject | null> {
  const listed = await readSubjects(db, userId);
  return listed.subjects.find((item) => item.id === parseRowId(id)) ?? null;
}

export function subjectMethods(db: D1Database, userId: UserId, now: () => number) {
  return {
    listSubjects: () => readSubjects(db, userId),

    getSubject: (id: string) => subjectById(db, userId, id),

    async createSubject(input) {
      const id = parseRowId(crypto.randomUUID());
      try {
        const written = await db.batch([
          db.prepare("UPDATE users SET created_at = created_at WHERE id = ?").bind(userId),
          db
            .prepare(
              `INSERT INTO review_subjects (user_id, id, name, name_key, color_seq, color, created_at)
               SELECT ?, ?, ?, ?, next_subject_color_seq, NULL, ?
               FROM users WHERE id = ?`,
            )
            .bind(userId, id, input.name, input.nameKey, now(), userId),
          db.prepare("UPDATE users SET next_subject_color_seq = next_subject_color_seq + 1 WHERE id = ?").bind(userId),
        ]);
        if ((written[1]?.meta?.changes ?? 0) < 1) {
          throw new Error("Subject did not persist");
        }
      } catch (error) {
        if (isNameTaken(error)) {
          throw new ConflictError("Subject name is taken");
        }
        throw error;
      }
      const stored = await subjectById(db, userId, id);
      if (!stored) {
        throw new Error("Subject did not persist");
      }
      return stored;
    },

    async patchSubject(id, patch) {
      const subjectId = parseRowId(id);
      const current = await subjectById(db, userId, subjectId);
      if (!current) {
        return null;
      }
      if (patch.name === undefined && patch.color === undefined) {
        return current;
      }
      const name = patch.name?.name ?? current.name;
      const nameKey = patch.name?.nameKey;
      const color = patch.color === undefined ? current.color : patch.color;
      try {
        await db.batch([
          db.prepare("UPDATE users SET created_at = created_at WHERE id = ?").bind(userId),
          nameKey === undefined
            ? db
                .prepare("UPDATE review_subjects SET color = ? WHERE user_id = ? AND id = ?")
                .bind(color, userId, subjectId)
            : db
                .prepare("UPDATE review_subjects SET name = ?, name_key = ?, color = ? WHERE user_id = ? AND id = ?")
                .bind(name, nameKey, color, userId, subjectId),
        ]);
      } catch (error) {
        if (isNameTaken(error)) {
          throw new ConflictError("Subject name is taken");
        }
        throw error;
      }
      return subjectById(db, userId, subjectId);
    },

    async deleteSubject(id, moveToNone) {
      const subjectId = parseRowId(id);
      const current = await subjectById(db, userId, subjectId);
      if (!current) {
        return null;
      }
      if (!moveToNone) {
        const removed = await db
          .prepare(
            `DELETE FROM review_subjects
             WHERE user_id = ? AND id = ?
               AND NOT EXISTS (
                 SELECT 1 FROM review_items WHERE user_id = ? AND subject_id = ?
               )`,
          )
          .bind(userId, subjectId, userId, subjectId)
          .run();
        if ((removed.meta?.changes ?? 0) > 0) {
          return { movedCount: 0 };
        }
        const still = await subjectById(db, userId, subjectId);
        if (!still) {
          return null;
        }
        return { itemCount: still.itemCount };
      }
      const written = await db.batch([
        db.prepare("UPDATE users SET created_at = created_at WHERE id = ?").bind(userId),
        db.prepare("UPDATE review_items SET subject_id = NULL WHERE user_id = ? AND subject_id = ?").bind(userId, subjectId),
        db.prepare("DELETE FROM review_subjects WHERE user_id = ? AND id = ?").bind(userId, subjectId),
      ]);
      if ((written[2]?.meta?.changes ?? 0) < 1) {
        return null;
      }
      return { movedCount: written[1]?.meta?.changes ?? 0 };
    },
  } satisfies Partial<UserData>;
}

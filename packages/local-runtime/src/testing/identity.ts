import { DEFAULT_USER_ID, ValidationError, asUserId, type UserId } from "@workbench/domain";

const TEST_HEADER = "x-workbench-test-user";
const TEST_USER_A = "usr_test_a";
const TEST_USER_B = "usr_test_b";

export function resolveTestIdentity(request: Request): UserId {
  const raw = request.headers.get(TEST_HEADER);
  if (raw === TEST_USER_A || raw === TEST_USER_B) {
    return asUserId(raw);
  }
  return DEFAULT_USER_ID;
}

const NOW_HEADER = "x-workbench-test-now";

export function resolveTestNow(request: Request): number {
  const raw = request.headers.get(NOW_HEADER);
  if (raw === null || raw === "") {
    return Date.now();
  }
  if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new ValidationError("Invalid test clock");
  }
  return Number(raw);
}

export async function ensureTestUser(db: D1Database, userId: UserId): Promise<void> {
  await db.prepare("INSERT OR IGNORE INTO users (id, created_at) VALUES (?, 0)").bind(userId).run();
}

export async function resetReviewFixture(db: D1Database, userId: UserId): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM review_logs WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM review_items WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM review_sessions WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM review_libraries WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM review_subjects WHERE user_id = ?").bind(userId),
    db.prepare("UPDATE users SET goal_name = NULL, goal_on = NULL, next_subject_color_seq = 0 WHERE id = ?").bind(userId),
  ]);
}

export async function dangleReviewSubject(db: D1Database, userId: UserId, itemId: string, subjectId: string): Promise<boolean> {
  const written = await db
    .prepare("UPDATE review_items SET subject_id = ? WHERE user_id = ? AND id = ?")
    .bind(subjectId, userId, itemId)
    .run();
  return (written.meta?.changes ?? 0) > 0;
}

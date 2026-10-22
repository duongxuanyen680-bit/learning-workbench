import { DEFAULT_USER_ID, asUserId, type UserId } from "@workbench/domain";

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

export async function ensureTestUser(db: D1Database, userId: UserId): Promise<void> {
  await db.prepare("INSERT OR IGNORE INTO users (id, created_at) VALUES (?, 0)").bind(userId).run();
}

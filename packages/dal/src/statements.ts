import { ConflictError } from "@workbench/domain";

export function isCreateKeyConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /create_key|pages_row_create_key/i.test(message);
}

/**
 * 同一个创建键只建一次：建过就返回那时建好的，两次同时进来时后一次返回先写进去的那个。
 * existing 按键找已经建好的，没带键时传 null。
 */
export async function insertOnce<T>(existing: (() => Promise<T | null>) | null, create: () => Promise<T | null>): Promise<T | null> {
  if (existing === null) {
    return create();
  }
  const before = await existing();
  if (before) {
    return before;
  }
  try {
    return await create();
  } catch (error) {
    if (!isCreateKeyConflict(error)) {
      throw error;
    }
    const winner = await existing();
    if (!winner) {
      throw new ConflictError("Create key is in progress");
    }
    return winner;
  }
}

export const BIND_CHUNK = 80;

export function chunks<T>(items: readonly T[], size: number): T[][] {
  const groups: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    groups.push(items.slice(index, index + size));
  }
  return groups;
}

export function rollbackGuard(db: D1Database) {
  return db.prepare(
    `INSERT INTO databases (user_id, id)
     SELECT NULL, NULL
     WHERE changes() = 0`,
  );
}

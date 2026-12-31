export function isCreateKeyConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /create_key|pages_row_create_key/i.test(message);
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

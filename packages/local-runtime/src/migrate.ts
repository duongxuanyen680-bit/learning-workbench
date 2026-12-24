import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sqliteHandle, type SqliteD1 } from "./sqlite-d1";

export function applyMigrations(db: SqliteD1, migrationsDir: string): { applied: string[] } {
  const handle = sqliteHandle(db);
  handle.exec("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY)");
  const applied = new Set(
    handle
      .prepare("SELECT name FROM schema_migrations")
      .all()
      .map((row) => String(row["name"])),
  );
  const files = readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort();

  const done: string[] = [];
  for (const name of files) {
    if (applied.has(name)) {
      continue;
    }
    const sql = readFileSync(join(migrationsDir, name), "utf8");
    handle.exec("BEGIN IMMEDIATE");
    try {
      handle.exec(sql);
      handle.prepare("INSERT INTO schema_migrations (name) VALUES (?)").run(name);
      handle.exec("COMMIT");
    } catch (error) {
      if (handle.isTransaction) {
        handle.exec("ROLLBACK");
      }
      throw error;
    }
    done.push(name);
  }
  return { applied: done };
}

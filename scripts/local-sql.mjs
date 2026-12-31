import path from "node:path";
import { loadSource, MIGRATIONS_DIR } from "./repo.mjs";

const { openSqliteD1, applyMigrations, querySqlite } = await loadSource("@workbench/local-runtime");
const { DATABASE_FILE } = await loadSource("@workbench/local-runtime/data-files");

export function sqlitePathOf(persistDir) {
  return path.join(persistDir, DATABASE_FILE);
}

export function applyLocalMigrations(persistDir, migrationsDir = MIGRATIONS_DIR) {
  const db = openSqliteD1(sqlitePathOf(persistDir));
  try {
    return applyMigrations(db, migrationsDir);
  } finally {
    db.close();
  }
}

export function queryLocalSql(persistDir, sql) {
  return querySqlite(sqlitePathOf(persistDir), sql);
}

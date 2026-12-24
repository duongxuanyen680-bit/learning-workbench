import { register } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
await register(pathToFileURL(path.join(root, "scripts", "load-ts.mjs")).href, import.meta.url);
const { openSqliteD1, applyMigrations, querySqlite } = await import("@workbench/local-runtime");

const defaultMigrationsDir = path.join(root, "worker", "migrations");

export function sqlitePathOf(persistDir) {
  return path.join(persistDir, "main.sqlite");
}

export function applyLocalMigrations(persistDir, migrationsDir = defaultMigrationsDir) {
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

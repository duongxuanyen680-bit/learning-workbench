import {
  copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { sqliteHandle, type SqliteD1 } from "./sqlite-d1";

export class DatabaseCorruptError extends Error {
  readonly code = "CORRUPT_DB";
  override name = "DatabaseCorruptError";
}

export class SchemaVersionTooNewError extends Error {
  readonly code = "VERSION_TOO_NEW";
  readonly unknownMigrations: string[];
  readonly userVersion?: number;

  constructor(message: string, unknownMigrations: string[], userVersion?: number) {
    super(message);
    this.name = "SchemaVersionTooNewError";
    this.unknownMigrations = unknownMigrations;
    this.userVersion = userVersion;
  }
}

function isSqliteCorruptError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const code = error && typeof error === "object" && "code" in error ? error.code : "";
  return /SQLITE_NOTADB|SQLITE_CORRUPT|file is not a database|malformed/i.test(code + " " + message);
}

function rethrowDatabaseError(error: unknown): never {
  if (error instanceof DatabaseCorruptError || error instanceof SchemaVersionTooNewError) throw error;
  if (isSqliteCorruptError(error)) throw new DatabaseCorruptError("数据库文件损坏或格式无效", { cause: error });
  throw error;
}

function checkMigrations(handle: DatabaseSync, migrationsDir: string) {
  const applied = new Set(handle.prepare("SELECT name FROM schema_migrations").all().map((row) => String(row.name)));
  const files = readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort();
  const unknown = [...applied].filter((name) => !files.includes(name)).sort();
  if (unknown.length) throw new SchemaVersionTooNewError("数据库包含当前程序不识别的新迁移记录", unknown);
  return { applied, files };
}

function inspectReadOnly(path: string, migrationsDir: string): void {
  const ro = new DatabaseSync(path, { readOnly: true });
  try {
    const row = ro.prepare("PRAGMA quick_check(1)").get();
    if (!row || Object.values(row)[0] !== "ok") {
      throw new DatabaseCorruptError("数据库文件损坏，未通过完整性检查");
    }
    const userVersion = Number(ro.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    if (userVersion > 0) {
      throw new SchemaVersionTooNewError("数据库格式版本高于当前程序支持的版本", [], userVersion);
    }
    if (ro.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get()) {
      checkMigrations(ro, migrationsDir);
    }
  } finally {
    ro.close();
  }
}

export function inspectSqliteBeforeOpen(sqlitePath: string, migrationsDir: string): void {
  if (!existsSync(sqlitePath)) return;
  try {
    // 仅 readOnly 仍可能在 WAL 模式下生成 -wal 和 -shm。immutable 不会读取未合并的 WAL，
    // 因此有日志时在私有副本上检查，让 SQLite 在副本旁重建共享内存。
    const wal = sqlitePath + "-wal";
    if (!existsSync(wal) || statSync(wal).size === 0) {
      return inspectReadOnly(pathToFileURL(sqlitePath).href + "?immutable=1", migrationsDir);
    }
    const dir = mkdtempSync(join(tmpdir(), "workbench-check-"));
    const copy = join(dir, "main.sqlite");
    try {
      copyFileSync(sqlitePath, copy);
      copyFileSync(wal, copy + "-wal");
      inspectReadOnly(copy, migrationsDir);
    } finally {
      for (const name of readdirSync(dir)) unlinkSync(join(dir, name));
      rmdirSync(dir);
    }
  } catch (error) {
    rethrowDatabaseError(error);
  }
}

export function applyMigrations(db: SqliteD1, migrationsDir: string): { applied: string[] } {
  try {
    return migrate(sqliteHandle(db), migrationsDir);
  } catch (error) {
    rethrowDatabaseError(error);
  }
}

function migrate(handle: DatabaseSync, migrationsDir: string): { applied: string[] } {
  handle.exec("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY)");
  const { applied, files } = checkMigrations(handle, migrationsDir);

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

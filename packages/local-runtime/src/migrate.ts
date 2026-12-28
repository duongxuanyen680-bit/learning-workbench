import { createHash } from "node:crypto";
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

export function listMigrationFiles(migrationsDir: string): string[] {
  return readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort();
}

/** 已有内容的数据库还需执行多少迁移。新建的空库返回 0，不需要升级前备份。 */
export function pendingUpgradeCount(db: SqliteD1, migrationsDir: string): number {
  const handle = sqliteHandle(db);
  const tables = handle.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all().map((row) => String(row.name));
  if (!tables.length) return 0;
  const files = listMigrationFiles(migrationsDir);
  if (!tables.includes("schema_migrations")) return files.length;
  const { applied } = checkMigrations(handle, migrationsDir);
  return files.filter((name) => !applied.has(name)).length;
}

function checkMigrations(handle: DatabaseSync, migrationsDir: string) {
  const applied = new Set(handle.prepare("SELECT name FROM schema_migrations").all().map((row) => String(row.name)));
  const files = listMigrationFiles(migrationsDir);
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

export interface DatabaseFacts {
  migrations: string[];
  foreignKeyIssues: number;
  counts: Record<string, number>;
  samples: Record<string, string>;
}

const SAMPLE_ROWS = 20;

function plain(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return { sha256: createHash("sha256").update(value).digest("hex") };
  return value;
}

export interface AttachmentRow {
  id: string;
  name: string;
  key: string;
  size: number;
}

/** 只读检查快照。immutable 避免在备份旁生成 WAL 和共享内存文件。 */
export function inspectSnapshot(path: string): { facts: DatabaseFacts; attachments: AttachmentRow[] } {
  const db = new DatabaseSync(pathToFileURL(path).href + "?immutable=1", { readOnly: true });
  try {
    const check = db.prepare("PRAGMA integrity_check(1)").get();
    if (!check || Object.values(check)[0] !== "ok") {
      throw new DatabaseCorruptError("数据库未通过完整性检查");
    }
    const counts: Record<string, number> = {};
    const samples: Record<string, string> = {};
    const tables = db.prepare(
      "SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all();
    for (const table of tables) {
      const name = String(table.name);
      const quoted = '"' + name.replaceAll('"', '""') + '"';
      counts[name] = Number(db.prepare("SELECT COUNT(*) AS c FROM " + quoted).get()?.c ?? 0);
      const orders = Number(table.wr) ? [""] : [" ORDER BY rowid", " ORDER BY rowid DESC"];
      const hash = createHash("sha256");
      for (const order of orders) {
        for (const row of db.prepare("SELECT * FROM " + quoted + order + " LIMIT " + SAMPLE_ROWS).all()) {
          hash.update(JSON.stringify(Object.values(row).map(plain)) + "\n");
        }
      }
      samples[name] = hash.digest("hex");
    }
    const has = (name: string) => name in counts;
    // 升级前的旧库可能还没有附件名列，已有的列也允许为空。
    const named = db.prepare("SELECT 1 FROM pragma_table_info('files') WHERE name = 'name'").get() !== undefined;
    return {
      facts: {
        migrations: has("schema_migrations")
          ? db.prepare("SELECT name FROM schema_migrations ORDER BY name").all().map((row) => String(row.name))
          : [],
        foreignKeyIssues: db.prepare("PRAGMA foreign_key_check").all().length,
        counts,
        samples,
      },
      attachments: has("files")
        ? db.prepare("SELECT id, " + (named ? "COALESCE(name, id)" : "id") + " AS name, r2_key, byte_count FROM files WHERE status = 'ready' ORDER BY id").all().map((row) => ({
            id: String(row.id), name: String(row.name), key: String(row.r2_key), size: Number(row.byte_count),
          }))
        : [],
    };
  } finally {
    db.close();
  }
}

/** 本次连接累计改动的行数，包含请求、定时清理等所有写入。 */
export function databaseChanges(db: SqliteD1): number {
  return Number(sqliteHandle(db).prepare("SELECT total_changes() AS c").get()?.c ?? 0);
}

/** 备份前估算所需空间。 */
export function measureWorkspace(handle: DatabaseSync): { databaseBytes: number; attachmentBytes: number } {
  const databaseBytes = Number(handle.prepare("SELECT page_count * page_size AS c FROM pragma_page_count, pragma_page_size").get()?.c ?? 0);
  const hasFiles = handle.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'files'").get();
  const attachmentBytes = hasFiles
    ? Number(handle.prepare("SELECT COALESCE(SUM(byte_count), 0) AS c FROM files WHERE status = 'ready'").get()?.c ?? 0)
    : 0;
  return { databaseBytes, attachmentBytes };
}

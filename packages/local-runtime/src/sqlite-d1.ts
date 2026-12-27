import { DatabaseSync, type StatementSync } from "node:sqlite";

type SqliteValue = null | number | bigint | string | Uint8Array;

export type SqliteD1 = D1Database & {
  close(): void;
  readonly sqlitePath: string;
};

type BoundStatement = D1PreparedStatement & {
  readonly sql: string;
  readonly params: readonly SqliteValue[];
};

const handles = new WeakMap<SqliteD1, DatabaseSync>();

export function sqliteHandle(db: SqliteD1): DatabaseSync {
  const handle = handles.get(db);
  if (!handle) {
    throw new Error("Unknown SqliteD1 instance");
  }
  return handle;
}

function isSqliteValue(value: unknown): value is SqliteValue {
  return (
    value === null ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "string" ||
    value instanceof Uint8Array
  );
}

function toSqliteValue(value: unknown): SqliteValue {
  if (value === undefined) {
    return null;
  }
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  if (isSqliteValue(value)) {
    return value;
  }
  throw new TypeError("Cannot bind " + typeof value + " to a SQLite parameter");
}

function plainRow(row: Record<string, unknown>): Record<string, unknown> {
  return { ...row };
}

function hasRemainingSql(rest: string): boolean {
  let i = 0;
  while (i < rest.length) {
    const ch = rest[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ";") {
      i += 1;
      continue;
    }
    if (ch === "-" && rest[i + 1] === "-") {
      const nl = rest.indexOf("\n", i + 2);
      if (nl === -1) {
        return false;
      }
      i = nl + 1;
      continue;
    }
    if (ch === "/" && rest[i + 1] === "*") {
      const end = rest.indexOf("*/", i + 2);
      if (end === -1) {
        return true;
      }
      i = end + 2;
      continue;
    }
    return true;
  }
  return false;
}

function isBoundStatement(statement: D1PreparedStatement): statement is BoundStatement {
  return "sql" in statement && "params" in statement;
}

function unsupported(name: string): never {
  throw new Error("D1 " + name + " is not supported by SqliteD1Adapter");
}

export function openSqliteD1(sqlitePath: string): SqliteD1 {
  const handle = new DatabaseSync(sqlitePath);
  try {
    handle.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  } catch (error) {
    try { handle.close(); } catch { /* 保留初始化错误 */ }
    throw error;
  }

  const scalar = (sql: string): number => Number(handle.prepare(sql).get()?.["c"] ?? 0);

  function execute(statement: D1PreparedStatement): D1Result<Record<string, unknown>> {
    if (!isBoundStatement(statement)) {
      throw new TypeError("Statement was not prepared by SqliteD1Adapter");
    }
    const prepared: StatementSync = handle.prepare(statement.sql);
    let results: Record<string, unknown>[] = [];
    let changes: number;
    let lastRowId: number;
    if (prepared.columns().length > 0) {
      const totalBefore = scalar("SELECT total_changes() AS c");
      results = prepared.all(...statement.params).map(plainRow);
      // 只读语句不改动 total_changes，此时 changes() 仍是上一条语句的值，按 D1 记 0。
      changes = scalar("SELECT total_changes() AS c") > totalBefore ? scalar("SELECT changes() AS c") : 0;
      lastRowId = scalar("SELECT last_insert_rowid() AS c");
    } else {
      const run = prepared.run(...statement.params);
      changes = Number(run.changes);
      lastRowId = Number(run.lastInsertRowid);
    }
    return {
      success: true,
      results,
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: 0,
        rows_written: 0,
        last_row_id: lastRowId,
        changed_db: changes > 0,
        changes,
      },
    };
  }

  function prepareBound(sql: string, params: readonly SqliteValue[]): BoundStatement {
    const firstColumn = async (colName?: string): Promise<unknown> => {
      const row = (await statement.all()).results[0];
      if (row === undefined) {
        return null;
      }
      if (colName === undefined) {
        return row;
      }
      return row[colName] ?? null;
    };
    const statement: BoundStatement = {
      sql,
      params,
      bind: (...values: unknown[]) => prepareBound(sql, values.map(toSqliteValue)),
      first: firstColumn as D1PreparedStatement["first"],
      all: async <T = Record<string, unknown>>() => execute(statement) as D1Result<T>,
      run: async <T = Record<string, unknown>>() => execute(statement) as D1Result<T>,
      raw: () => unsupported("raw"),
    };
    return statement;
  }

  const db: SqliteD1 = {
    sqlitePath,
    prepare: (sql: string) => prepareBound(sql, []),
    batch: async <T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> => {
      handle.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map((statement) => execute(statement) as D1Result<T>);
        handle.exec("COMMIT");
        return results;
      } catch (error) {
        if (handle.isTransaction) {
          handle.exec("ROLLBACK");
        }
        throw error;
      }
    },
    exec: async (sql: string) => {
      handle.exec(sql);
      return { count: 0, duration: 0 };
    },
    withSession: () => unsupported("withSession"),
    dump: () => unsupported("dump"),
    close: () => handle.close(),
  };
  handles.set(db, handle);
  return db;
}

export function querySqlite(sqlitePath: string, sql: string): Record<string, unknown>[] {
  const handle = new DatabaseSync(sqlitePath);
  try {
    handle.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    const prepared = handle.prepare(sql);
    // prepare 只编译第一条语句；其后若还有语句，整段交给 exec 执行，避免后续语句被静默丢弃。
    const rest = sql.slice(prepared.sourceSQL.length);
    if (!hasRemainingSql(rest)) {
      if (prepared.columns().length > 0) {
        return prepared.all().map(plainRow);
      }
      prepared.run();
      return [];
    }
    handle.exec(sql);
    return [];
  } finally {
    handle.close();
  }
}

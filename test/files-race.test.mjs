import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { register } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
await register(pathToFileURL(path.join(root, "scripts/load-ts.mjs")).href, import.meta.url);

const { forUser } = await import("@workbench/dal");
const { routeFiles } = await import("../worker/src/files.ts");
const { mapError } = await import("../worker/src/http.ts");

const USER_A = "usr_test_a";
const ORIGIN = "http://127.0.0.1:8787";
const PENDING_MS = 15 * 60 * 1000;
const MIGRATIONS_DIR = path.join(root, "worker", "migrations");
const MIGRATIONS_SQL = readdirSync(MIGRATIONS_DIR)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => readFileSync(path.join(MIGRATIONS_DIR, name), "utf8"));

class TestFixedLengthStream extends TransformStream {
  constructor(expectedLength) {
    let total = 0;
    super({
      transform(chunk, controller) {
        const bytes = chunk instanceof Uint8Array
          ? chunk
          : chunk instanceof ArrayBuffer
            ? new Uint8Array(chunk)
            : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        total += bytes.byteLength;
        if (total > expectedLength) {
          controller.error(new TypeError("Attempted to write more bytes than FixedLengthStream expected"));
          return;
        }
        controller.enqueue(bytes.slice());
      },
      flush(controller) {
        if (total !== expectedLength) {
          controller.error(new TypeError("FixedLengthStream ended before expected byte count"));
        }
      },
    });
  }
}

function toBytes(input) {
  return input instanceof ArrayBuffer
    ? new Uint8Array(input)
    : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
}

function openMemoryD1() {
  const handle = new DatabaseSync(":memory:");
  handle.exec("PRAGMA foreign_keys = ON;");
  for (const sql of MIGRATIONS_SQL) {
    handle.exec(sql);
  }
  handle.prepare("INSERT OR IGNORE INTO users (id, created_at) VALUES (?, 0)").run(USER_A);

  const scalar = (sql) => Number(handle.prepare(sql).get()?.c ?? 0);

  function execute(statement) {
    const prepared = handle.prepare(statement.sql);
    let results = [];
    let changes;
    let lastRowId;
    if (prepared.columns().length > 0) {
      const beforeChanges = scalar("SELECT total_changes() AS c");
      results = prepared.all(...statement.params).map((row) => ({ ...row }));
      changes = scalar("SELECT total_changes() AS c") > beforeChanges ? scalar("SELECT changes() AS c") : 0;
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

  function prepareBound(sql, params) {
    const statement = {
      sql,
      params,
      bind: (...values) => prepareBound(sql, values),
      first: async (colName) => {
        const row = execute(statement).results[0];
        if (row === undefined) {
          return null;
        }
        return colName === undefined ? row : (row[colName] ?? null);
      },
      all: async () => execute(statement),
      run: async () => execute(statement),
    };
    return statement;
  }

  return {
    raw: handle,
    prepare: (sql) => prepareBound(sql, []),
    batch: async (statements) => {
      handle.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map(execute);
        handle.exec("COMMIT");
        return results;
      } catch (error) {
        if (handle.isTransaction) {
          handle.exec("ROLLBACK");
        }
        throw error;
      }
    },
    close: () => handle.close(),
  };
}

function createMemoryObjects() {
  const blobs = new Map();
  return {
    async put(key, body) {
      const bytes = body instanceof Uint8Array
        ? body.slice()
        : body instanceof ArrayBuffer
          ? new Uint8Array(body.slice(0))
          : new Uint8Array(await new Response(body).arrayBuffer());
      blobs.set(key, bytes);
    },
    async get(key) {
      const bytes = blobs.get(key);
      if (!bytes) {
        return null;
      }
      return { body: new Response(bytes.slice()).body, byteCount: bytes.byteLength };
    },
    async delete(key) {
      blobs.delete(key);
    },
    has: (key) => blobs.has(key),
    readText: (key) => {
      const bytes = blobs.get(key);
      return bytes ? new TextDecoder().decode(bytes) : null;
    },
  };
}

function body(result) {
  return JSON.parse(result.text);
}

function assertError(result, status, code) {
  assert.equal(result.status, status, result.text);
  const parsed = body(result);
  assert.equal(parsed.error.code, code);
  assert.equal(typeof parsed.error.message, "string");
  assert.deepEqual(Object.keys(parsed.error).sort(), ["code", "message"]);
}

async function callRoute(db, objects, pathname, init, at) {
  const url = new URL(pathname, ORIGIN);
  const request = new Request(url, init);
  let response;
  try {
    response = await routeFiles(request, url, USER_A, forUser(db, USER_A, objects, () => at), objects);
  } catch (error) {
    response = mapError(error);
  }
  assert.ok(response, `Expected routeFiles to handle ${init.method ?? "GET"} ${pathname}`);
  return { status: response.status, text: await response.text() };
}

async function preparePutRace(t) {
  const db = openMemoryD1();
  t.after(() => db.close());
  const store = createMemoryObjects();
  const now = Date.UTC(2026, 9, 24, 11);
  const fields = { name: "竞态.txt", contentType: "text/plain", byteCount: 4 };

  async function reserveAt(ts) {
    return callRoute(
      db,
      store,
      "/api/files",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fields),
      },
      ts,
    );
  }

  const created = await reserveAt(now);
  assert.equal(created.status, 201, created.text);
  const { id, uploadPath } = body(created);

  async function putRaw(text, ts) {
    return callRoute(db, store, uploadPath, { method: "PUT", body: text }, ts);
  }

  function fileRow(fileId) {
    return db.raw
      .prepare("SELECT id, status, expires_at FROM files WHERE user_id = ? AND id = ?")
      .get(USER_A, fileId) ?? null;
  }

  async function uploadWith(overrides) {
    const deleteSpy = t.mock.fn((key) => store.delete(key));
    const objects = { ...store, delete: deleteSpy, ...overrides };
    const result = await callRoute(db, objects, uploadPath, { method: "PUT", body: "race" }, now);
    return { id, ...result, objects };
  }

  return { db, store, now, fields, uploadPath, id, reserveAt, putRaw, fileRow, uploadWith };
}

let prevFixedLengthStream;
let prevTimingSafeEqual;

before(() => {
  prevFixedLengthStream = Object.getOwnPropertyDescriptor(globalThis, "FixedLengthStream");
  Object.defineProperty(globalThis, "FixedLengthStream", {
    value: TestFixedLengthStream,
    configurable: true,
    writable: true,
  });
  const subtleProto = Object.getPrototypeOf(globalThis.crypto.subtle);
  prevTimingSafeEqual = Object.getOwnPropertyDescriptor(subtleProto, "timingSafeEqual");
  Object.defineProperty(subtleProto, "timingSafeEqual", {
    value(a, b) {
      return timingSafeEqual(toBytes(a), toBytes(b));
    },
    configurable: true,
  });
});

after(() => {
  if (prevFixedLengthStream) {
    Object.defineProperty(globalThis, "FixedLengthStream", prevFixedLengthStream);
  } else {
    delete globalThis.FixedLengthStream;
  }
  const subtleProto = Object.getPrototypeOf(globalThis.crypto.subtle);
  if (prevTimingSafeEqual) {
    Object.defineProperty(subtleProto, "timingSafeEqual", prevTimingSafeEqual);
  } else {
    delete subtleProto.timingSafeEqual;
  }
});

describe("putContent expiry and orphan races (Workers)", { concurrency: false }, () => {
  test("PUT 落盘前槽位已被并发申请清理，返回上传过期并删除晚写入的孤儿对象", async (t) => {
    const { store, now, id, reserveAt, fileRow, uploadWith } = await preparePutRace(t);
    const put = t.mock.fn(async (key, stream) => {
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      const next = await reserveAt(now + PENDING_MS + 1);
      assert.equal(next.status, 201, next.text);
      assert.equal(fileRow(id), null);
      await store.put(key, bytes);
    });
    const result = await uploadWith({ put });
    assert.equal(put.mock.callCount(), 1);
    assert.equal(result.status, 409, result.text);
    assert.deepEqual(body(result), { error: { code: "CONFLICT", message: "Upload expired" } });
    assert.equal(fileRow(id), null);
    const [key] = put.mock.calls[0].arguments;
    assert.equal(store.has(key), false);
  });

  async function putWithHeadRace(t, readHead) {
    const ctx = await preparePutRace(t);
    const get = t.mock.fn(async (key) => {
      const stored = await ctx.store.get(key);
      assert.equal(await new Response(stored.body).text(), "race");
      return readHead({ ...ctx, key });
    });
    const result = await ctx.uploadWith({ get });
    assert.equal(get.mock.callCount(), 1);
    return { ...result, store: ctx.store, fileRow: ctx.fileRow, key: get.mock.calls[0].arguments[0] };
  }

  test("PUT 写入后、读取文件头前被并发申请清理，返回上传过期", async (t) => {
    const result = await putWithHeadRace(t, async ({ store, key, now, reserveAt }) => {
      const next = await reserveAt(now + PENDING_MS + 1);
      assert.equal(next.status, 201, next.text);
      const missing = await store.get(key);
      assert.equal(missing, null);
      return missing;
    });
    assert.equal(result.status, 409, result.text);
    assert.deepEqual(body(result), { error: { code: "CONFLICT", message: "Upload expired" } });
    assert.equal(result.fileRow(result.id), null);
  });

  test("PUT 回读对象缺失且槽位已过期，清理残留的 pending 行", async (t) => {
    const result = await putWithHeadRace(t, async ({ db, store, key, id }) => {
      await store.delete(key);
      db.raw.prepare("UPDATE files SET expires_at = 0 WHERE id = ?").run(id);
      return store.get(key);
    });
    assertError(result, 409, "CONFLICT");
    assert.equal(body(result).error.message, "Upload expired");
    assert.equal(result.fileRow(result.id), null);
  });

  test("PUT 回读对象缺失时，另一上传已完成则返回其元数据并保留字节", async (t) => {
    let completed;
    const result = await putWithHeadRace(t, async ({ store, key, now, putRaw }) => {
      await store.delete(key);
      const missing = await store.get(key);
      assert.equal(missing, null);
      completed = await putRaw("done", now);
      assert.equal(completed.status, 200, completed.text);
      return missing;
    });
    assert.equal(result.status, 200, result.text);
    assert.deepEqual(body(result), body(completed));
    assert.equal(result.objects.delete.mock.callCount(), 0);
    assert.equal(result.store.readText(result.key), "done");
  });

  test("PUT 回读对象缺失但槽位仍有效，返回冲突并保留 pending", async (t) => {
    const result = await putWithHeadRace(t, async ({ store, key }) => {
      await store.delete(key);
      return store.get(key);
    });
    assertError(result, 409, "CONFLICT");
    assert.equal(body(result).error.message, "Upload content missing");
    assert.equal(result.objects.delete.mock.callCount(), 0);
    assert.equal(result.fileRow(result.id).status, "pending");
  });
});

import assert from "node:assert/strict";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
await register(pathToFileURL(path.join(root, "scripts", "load-ts.mjs")).href, import.meta.url);
const { openLocalRuntime, openSqliteD1, applyMigrations, querySqlite } = await import("@workbench/local-runtime");
const migrationsDir = path.join(root, "worker", "migrations");

let dir;
let db;

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "workbench-sqlite-d1-"));
  db = openSqliteD1(path.join(dir, "main.sqlite"));
});

after(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

test("17 个迁移按文件名顺序应用，二次应用幂等", async () => {
  const files = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
  assert.equal(files.length, 17);

  const first = applyMigrations(db, migrationsDir);
  assert.deepEqual(first.applied, files);
  assert.deepEqual(
    querySqlite(path.join(dir, "main.sqlite"), "SELECT name FROM schema_migrations ORDER BY name").map((row) => row.name),
    files,
  );
  assert.equal(querySqlite(path.join(dir, "main.sqlite"), "SELECT count(*) AS c FROM sqlite_master WHERE name = 'search_fts'")[0].c, 1);

  const second = applyMigrations(db, migrationsDir);
  assert.deepEqual(second.applied, []);
});

test("目录暂时缺少迁移文件时先应用现有文件，文件回来后再补上", async () => {
  const partialDir = path.join(dir, "partial-migrations");
  await cp(migrationsDir, partialDir, { recursive: true });
  await rm(path.join(partialDir, "0016_subjects.sql"));
  const other = openSqliteD1(path.join(dir, "partial.sqlite"));
  try {
    const first = applyMigrations(other, partialDir);
    assert.equal(first.applied.length, 16);
    assert.equal(first.applied.includes("0016_subjects.sql"), false);
    assert.deepEqual(first.applied.at(-1), "0017_review_item_created_at.sql");
    await cp(path.join(migrationsDir, "0016_subjects.sql"), path.join(partialDir, "0016_subjects.sql"));
    assert.deepEqual(applyMigrations(other, partialDir).applied, ["0016_subjects.sql"]);
    assert.deepEqual(applyMigrations(other, partialDir).applied, []);
  } finally {
    other.close();
  }
});

test("打开连接即设置 WAL、foreign_keys 与 busy_timeout", async () => {
  assert.equal((await db.prepare("PRAGMA journal_mode").first("journal_mode")), "wal");
  assert.equal((await db.prepare("PRAGMA foreign_keys").first("foreign_keys")), 1);
  assert.equal((await db.prepare("PRAGMA busy_timeout").first("timeout")), 5000);
});

test("first() 无行返回 null，bind(null) 可读回 null，undefined 按 null 绑定", async () => {
  const missing = await db.prepare("SELECT id FROM users WHERE id = ?").bind("nobody").first();
  assert.equal(missing, null);

  await db.prepare("INSERT INTO users (id, created_at, accent) VALUES (?, ?, ?)").bind("usr_null", 1, null).run();
  const row = await db.prepare("SELECT accent FROM users WHERE id = ?").bind("usr_null").first();
  assert.deepEqual(row, { accent: null });

  await db.prepare("INSERT INTO users (id, created_at, accent) VALUES (?, ?, ?)").bind("usr_undef", 1, undefined).run();
  assert.equal(await db.prepare("SELECT accent FROM users WHERE id = ?").bind("usr_undef").first("accent"), null);
});

test("INSERT ... RETURNING 的 all().results[0] 有行", async () => {
  const inserted = await db
    .prepare("INSERT INTO users (id, created_at) VALUES (?, ?) RETURNING id, created_at")
    .bind("usr_returning", 7)
    .all();
  assert.equal(inserted.success, true);
  assert.deepEqual(inserted.results[0], { id: "usr_returning", created_at: 7 });
  assert.equal(inserted.meta.changes, 1);
});

test("run().meta.changes 始终是数字：插入为 1，未命中更新为 0", async () => {
  const inserted = await db.prepare("INSERT INTO users (id, created_at) VALUES (?, ?)").bind("usr_changes", 1).run();
  assert.equal(typeof inserted.meta.changes, "number");
  assert.equal(inserted.meta.changes, 1);

  const missed = await db.prepare("UPDATE users SET created_at = ? WHERE id = ?").bind(2, "usr_missing").run();
  assert.equal(typeof missed.meta.changes, "number");
  assert.equal(missed.meta.changes, 0);

  const hit = await db.prepare("UPDATE users SET created_at = ? WHERE id = ?").bind(2, "usr_changes").run();
  assert.equal(hit.meta.changes, 1);

  const selected = await db.prepare("SELECT id FROM users").all();
  assert.equal(selected.meta.changes, 0);
  assert.equal(selected.results.length > 0, true);
  assert.deepEqual(await db.prepare("SELECT id FROM users WHERE id = ?").bind("none").all().then((r) => r.results), []);
});

test("bind 返回新语句，原语句可再次绑定", async () => {
  const base = db.prepare("SELECT id FROM users WHERE id = ?");
  assert.deepEqual(await base.bind("usr_changes").first(), { id: "usr_changes" });
  assert.deepEqual(await base.bind("usr_null").first(), { id: "usr_null" });
});

test("batch 中第二句失败后第一句的写入消失，并保留 SQLite 原生错误子串", async () => {
  await assert.rejects(
    db.batch([
      db.prepare("INSERT INTO users (id, created_at) VALUES (?, ?)").bind("usr_batch_a", 1),
      db.prepare("INSERT INTO users (id, created_at) VALUES (?, ?)").bind("usr_changes", 1),
    ]),
    (error) => error instanceof Error && error.message.includes("UNIQUE") && /constraint failed/i.test(error.message),
  );
  assert.equal(await db.prepare("SELECT id FROM users WHERE id = ?").bind("usr_batch_a").first(), null);

  const ok = await db.batch([
    db.prepare("INSERT INTO users (id, created_at) VALUES (?, ?)").bind("usr_batch_b", 1),
    db.prepare("UPDATE users SET created_at = ? WHERE id = ?").bind(3, "usr_missing"),
    db.prepare("INSERT INTO users (id, created_at) VALUES (?, ?) RETURNING id").bind("usr_batch_c", 1),
  ]);
  assert.equal(ok.length, 3);
  assert.equal(ok[0].meta.changes, 1);
  assert.equal(ok[1].meta.changes, 0);
  assert.deepEqual(ok[2].results, [{ id: "usr_batch_c" }]);
});

test("batch 后一句能看见前一句的 changes()", async () => {
  const results = await db.batch([
    db.prepare("UPDATE users SET created_at = ? WHERE id = ?").bind(5, "usr_batch_b"),
    db.prepare("UPDATE users SET created_at = ? WHERE changes() > 0 AND id = ?").bind(6, "usr_batch_c"),
    db.prepare("UPDATE users SET created_at = ? WHERE id = ?").bind(5, "usr_missing"),
    db.prepare("UPDATE users SET created_at = ? WHERE changes() > 0 AND id = ?").bind(9, "usr_batch_c"),
  ]);
  assert.deepEqual(results.map((r) => r.meta.changes), [1, 1, 0, 0]);
  assert.equal(await db.prepare("SELECT created_at FROM users WHERE id = ?").bind("usr_batch_c").first("created_at"), 6);
});

test("rollbackGuard 同类 SQL 能让整批失败并回滚", async () => {
  await assert.rejects(
    db.batch([
      db.prepare("INSERT INTO users (id, created_at) VALUES (?, ?)").bind("usr_guard", 1),
      db.prepare("UPDATE users SET created_at = ? WHERE id = ?").bind(1, "usr_missing"),
      db.prepare("INSERT INTO databases (user_id, id) SELECT NULL, NULL WHERE changes() = 0"),
    ]),
    (error) => error instanceof Error && /NOT NULL constraint failed: databases\./.test(error.message),
  );
  assert.equal(await db.prepare("SELECT id FROM users WHERE id = ?").bind("usr_guard").first(), null);

  const guardPasses = await db.batch([
    db.prepare("INSERT INTO users (id, created_at) VALUES (?, ?)").bind("usr_guard", 1),
    db.prepare("INSERT INTO databases (user_id, id) SELECT NULL, NULL WHERE changes() = 0"),
  ]);
  assert.deepEqual(guardPasses.map((r) => r.meta.changes), [1, 0]);
});

test("search_fts trigram 支持中文子串检索", async () => {
  await db
    .prepare("INSERT INTO search_docs (user_id, kind, doc_id, page_id, text) VALUES (?, 'page', ?, ?, ?)")
    .bind("usr_changes", "doc_fts", "doc_fts", "考研数学复习")
    .run();
  const hits = await db.prepare("SELECT d.doc_id FROM search_fts JOIN search_docs d ON d.rowid = search_fts.rowid WHERE search_fts MATCH ?")
    .bind('"考研数"')
    .all();
  assert.deepEqual(hits.results, [{ doc_id: "doc_fts" }]);
  const short = await db.prepare("SELECT rowid FROM search_fts WHERE search_fts MATCH ?").bind('"数学"').all();
  assert.deepEqual(short.results, []);
});

test("querySqlite 可执行写入并返回空数组", async () => {
  const file = path.join(dir, "main.sqlite");
  assert.deepEqual(querySqlite(file, "UPDATE users SET created_at = 8 WHERE id = 'usr_changes'"), []);
  assert.deepEqual(querySqlite(file, "SELECT created_at FROM users WHERE id = 'usr_changes'"), [{ created_at: 8 }]);
});

test("querySqlite 多语句脚本逐条执行，单语句查询仍返回行", async () => {
  const file = path.join(dir, "multi.sqlite");
  querySqlite(file, "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);");
  const script = [
    "-- 种子数据",
    "INSERT INTO items (name) VALUES ('甲;一');",
    "INSERT INTO items (name) VALUES ('乙');",
    "/* 末尾注释 */",
    "",
  ].join("\n");
  assert.deepEqual(querySqlite(file, script), []);
  assert.deepEqual(querySqlite(file, "SELECT name FROM items ORDER BY id;  "), [{ name: "甲;一" }, { name: "乙" }]);
  assert.deepEqual(
    querySqlite(file, "INSERT INTO items (name) VALUES ('丙') RETURNING name; -- 写入并返回"),
    [{ name: "丙" }],
  );
  assert.deepEqual(querySqlite(file, "UPDATE items SET name = name WHERE id = 1; DELETE FROM items WHERE id = 2;"), []);
  assert.deepEqual(querySqlite(file, "SELECT id FROM items ORDER BY id"), [{ id: 1 }, { id: 3 }]);
});

test("页面与搜索索引一起写入：索引写入失败时整笔回滚，恢复后可重试且能搜到", async () => {
  const dataDir = path.join(dir, "atomic");
  const file = path.join(dataDir, "main.sqlite");
  const runtime = await openLocalRuntime({ dataDir, assetsDir: path.join(dataDir, "assets"), migrationsDir, mode: "prod" });
  const call = async (method, pathname, body) => {
    const response = await runtime.fetch(new Request("http://127.0.0.1" + pathname, {
      method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body),
    }));
    return { status: response.status, body: await response.json() };
  };
  const made = async (method, pathname, body) => {
    const result = await call(method, pathname, body);
    assert.ok(result.status < 300, JSON.stringify(result));
    return result.body;
  };
  const state = () => Object.fromEntries(["pages", "blocks", "databases", "search_docs"].map((table) =>
    [table, querySqlite(file, `SELECT * FROM ${table} ORDER BY rowid`)]));
  const addText = (id, text) => made("PUT", `/api/pages/${id}/blocks`, {
    upserts: [{ id: "b-" + id, parentBlockId: null, sortKey: "a0", type: "paragraph", props: {}, content: text, baseVersion: null }], deletes: [],
  });
  try {
    const page = await made("POST", "/api/pages", { title: "原有页面" });
    await addText(page.id, "普通正文");
    const table = await made("POST", "/api/databases", { pageId: (await made("POST", "/api/pages", { title: "数据库页" })).id, placement: "page" });
    const template = await made("POST", "/api/templates", { kind: "page", title: "原有模板", databaseId: null });
    await addText(template.id, "模板正文");
    const rowTemplate = await made("POST", "/api/templates", { kind: "database", title: "行模板", databaseId: table.id });
    await addText(rowTemplate.id, "行内正文");

    const writes = [
      ["POST", "/api/pages", { title: "新建页面甲" }, "新建页面甲"],
      ["POST", "/api/pages", { title: "套用模板乙", templateId: template.id }, "套用模板乙"],
      ["PATCH", `/api/pages/${page.id}`, { title: "改名页面丙" }, "改名页面丙"],
      ["POST", "/api/templates", { kind: "page", title: "新建模板丁", databaseId: null }, null],
      ["POST", "/api/templates", { kind: "database", title: "新建行模板戊", databaseId: table.id }, null],
      ["POST", `/api/pages/${page.id}/template`, {}, null],
      ["POST", `/api/databases/${table.id}/rows`, { title: "套用行模板己", templateId: rowTemplate.id }, null],
    ];
    for (const [method, pathname, body, query] of writes) {
      const before = state();
      querySqlite(file, "CREATE TRIGGER fail_index BEFORE INSERT ON search_docs BEGIN SELECT RAISE(ABORT, 'disk full'); END");
      const failed = await call(method, pathname, body);
      querySqlite(file, "DROP TRIGGER fail_index");
      assert.equal(failed.status, 500, pathname + JSON.stringify(failed));
      assert.deepEqual(state(), before, `${method} ${pathname} 失败后不得留下部分内容`);
      await made(method, pathname, body);
      assert.ok(state().search_docs.length >= before.search_docs.length);
      if (query) assert.match(JSON.stringify(await made("GET", "/api/search?q=" + encodeURIComponent(query))), new RegExp(query));
    }

    // 上级页面不存在时没有写入页面，也不能留下索引。
    const before = state();
    assert.equal((await call("POST", "/api/pages", { title: "孤立", parentId: crypto.randomUUID() })).status, 404);
    assert.deepEqual(state(), before);
  } finally {
    await runtime.close();
  }
});
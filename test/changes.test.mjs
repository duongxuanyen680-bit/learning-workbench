import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_dev } from "wrangler";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workerDir = path.join(root, "worker");
const wranglerBin = path.join(root, "node_modules", ".bin", "wrangler");
const USER_A = "usr_test_a";
const USER_B = "usr_test_b";
const HEADER = "x-workbench-test-user";
const CLOCK = "x-workbench-test-now";
const TITLE = "变更标题甲";
const BODY = "变更正文甲";
const FILE_NAME = "变更文件名甲.txt";
const wranglerEnv = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" };

let persistDir;
let worker;
let previousDir;

function body(result) {
  return JSON.parse(result.text);
}

function assertError(result, status, code) {
  assert.equal(result.status, status, result.text);
  const parsed = body(result);
  assert.equal(parsed.error.code, code);
  assert.equal(typeof parsed.error.message, "string");
  assert.deepEqual(Object.keys(parsed.error).sort(), ["code", "message"]);
  assert.equal(Object.hasOwn(parsed, "stack"), false);
  assert.equal(result.text.includes("D1_ERROR"), false);
  assert.equal(result.text.includes(TITLE), false);
}

function clock(ms) {
  return { [CLOCK]: String(ms) };
}

async function startWorker() {
  return unstable_dev("src/test-main.ts", {
    config: "wrangler.jsonc",
    local: true,
    persistTo: persistDir,
    ip: "127.0.0.1",
    inspectorPort: 0,
    logLevel: "error",
    experimental: {
      disableExperimentalWarning: true,
      testMode: true,
      disableDevRegistry: true,
      testScheduled: true,
    },
  });
}

async function send(user, pathname, options = {}) {
  const headers = new Headers(options.headers);
  if (user) {
    headers.set(HEADER, user);
  }
  const response = await worker.fetch(`http://127.0.0.1${pathname}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body,
  });
  return { status: response.status, text: await response.text() };
}

function changesPath(since, cursor, pageSize) {
  const params = new URLSearchParams();
  if (since !== undefined) {
    params.set("since", String(since));
  }
  if (cursor !== undefined) {
    params.set("cursor", cursor);
  }
  if (pageSize !== undefined) {
    params.set("pageSize", String(pageSize));
  }
  const query = params.toString();
  return query === "" ? "/api/changes" : `/api/changes?${query}`;
}

async function createPage(user, title, headers) {
  const result = await send(user, "/api/pages", {
    method: "POST",
    headers,
    body: JSON.stringify({ title }),
  });
  assert.equal(result.status, 201, result.text);
  return body(result);
}

function block(id, sortKey, content) {
  return {
    id,
    parentBlockId: null,
    sortKey,
    type: "paragraph",
    props: {},
    content,
    baseVersion: null,
  };
}

async function putBlocks(user, pageId, upserts, headers) {
  const result = await send(user, `/api/pages/${pageId}/blocks`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ upserts, deletes: [] }),
  });
  assert.equal(result.status, 200, result.text);
  return body(result);
}

async function uploadReady(user, name, headers) {
  const bytes = new TextEncoder().encode("笔记");
  const reserved = await send(user, "/api/files", {
    method: "POST",
    headers,
    body: JSON.stringify({ name, contentType: "text/plain", byteCount: bytes.byteLength }),
  });
  assert.equal(reserved.status, 201, reserved.text);
  const posted = body(reserved);
  const put = await send(user, posted.uploadPath, { method: "PUT", headers, body: bytes });
  assert.equal(put.status, 200, put.text);
  return posted.id;
}

async function createDatabase(user, pageId) {
  const result = await send(user, "/api/databases", {
    method: "POST",
    body: JSON.stringify({ pageId, placement: "page" }),
  });
  assert.equal(result.status, 201, result.text);
  return body(result);
}

async function addProperty(user, databaseId, fields, headers) {
  const result = await send(user, `/api/databases/${databaseId}/properties`, {
    method: "POST",
    headers,
    body: JSON.stringify(fields),
  });
  assert.equal(result.status, 201, result.text);
  return body(result);
}

function assertChange(item) {
  assert.deepEqual(Object.keys(item).sort(), ["deleted", "id", "kind", "updatedAt"]);
  assert.equal(item.kind === "page" || item.kind === "block" || item.kind === "file", true);
  assert.equal(typeof item.id, "string");
  assert.equal(typeof item.updatedAt, "string");
  assert.equal(Number.isNaN(Date.parse(item.updatedAt)), false);
  assert.equal(typeof item.deleted, "boolean");
}

function assertFeed(result) {
  assert.equal(result.status, 200, result.text);
  const parsed = body(result);
  assert.deepEqual(Object.keys(parsed).sort(), ["changes", "nextCursor"]);
  assert.ok(Array.isArray(parsed.changes));
  for (const item of parsed.changes) {
    assertChange(item);
  }
  assert.equal(parsed.nextCursor === null || typeof parsed.nextCursor === "string", true);
  return parsed;
}

async function pageOf(user, since, cursor, pageSize) {
  return assertFeed(await send(user, changesPath(since, cursor, pageSize)));
}

async function allChanges(user, since, pageSize) {
  const items = [];
  let cursor;
  for (;;) {
    const page = await pageOf(user, since, cursor, pageSize);
    items.push(...page.changes);
    if (page.nextCursor === null) {
      return items;
    }
    cursor = page.nextCursor;
  }
}

function byKey(item) {
  return `${item.kind}:${item.id}`;
}

describe("changes", { concurrency: false }, () => {
  before(async () => {
    previousDir = process.cwd();
    process.chdir(workerDir);
    persistDir = await mkdtemp(path.join(tmpdir(), "workbench-changes-"));
    execFileSync(
      wranglerBin,
      ["d1", "migrations", "apply", "workbench", "--local", "--persist-to", persistDir, "-c", "wrangler.jsonc"],
      { cwd: workerDir, env: wranglerEnv, stdio: "pipe" },
    );
    worker = await startWorker();
  });

  after(async () => {
    if (worker) {
      await worker.stop();
    }
    if (persistDir) {
      await rm(persistDir, { recursive: true, force: true });
    }
    if (previousDir) {
      process.chdir(previousDir);
    }
  });

  test("甲的增量含自己的页、块和文件，不含乙的 id 和标题", async () => {
    const stamp = Date.UTC(2030, 0, 1, 1);
    const page = await createPage(USER_A, TITLE, clock(stamp));
    const written = await putBlocks(USER_A, page.id, [block("chg-body", "a0", BODY)], clock(stamp));
    assert.equal(written.blocks.some((item) => item.id === "chg-body"), true);
    const fileId = await uploadReady(USER_A, FILE_NAME, clock(stamp));
    const other = await createPage(USER_B, "乙的页", clock(stamp));
    const pageFeed = await pageOf(USER_A, stamp);
    const keys = pageFeed.changes.map(byKey);
    assert.equal(keys.includes(`page:${page.id}`), true);
    assert.equal(keys.includes("block:chg-body"), true);
    assert.equal(keys.includes(`file:${fileId}`), true);
    assert.equal(keys.includes(`page:${other.id}`), false);
    assert.equal(pageFeed.changes.some((item) => item.id === other.id), false);
    const raw = await send(USER_A, changesPath(stamp));
    assert.equal(raw.text.includes(TITLE), false);
    assert.equal(raw.text.includes(BODY), false);
    assert.equal(raw.text.includes(FILE_NAME), false);
    assert.equal(raw.text.includes(other.id), false);
  });

  test("送进垃圾箱的页 deleted 为 true", async () => {
    const stamp = Date.UTC(2030, 0, 1, 2);
    const page = await createPage(USER_A, "进垃圾箱", clock(stamp));
    const trashed = await send(USER_A, `/api/pages/${page.id}`, { method: "DELETE", headers: clock(stamp + 1) });
    assert.equal(trashed.status, 200, trashed.text);
    const items = await allChanges(USER_A, stamp);
    const found = items.find((item) => item.kind === "page" && item.id === page.id);
    assert.ok(found);
    assert.equal(found.deleted, true);
  });

  test("彻底删除后增量里仍能看到这个页", async () => {
    const stamp = Date.UTC(2030, 0, 1, 3);
    const page = await createPage(USER_A, "马上清掉", clock(stamp));
    const trashed = await send(USER_A, `/api/pages/${page.id}`, { method: "DELETE", headers: clock(stamp) });
    assert.equal(trashed.status, 200, trashed.text);
    const purged = await send(USER_A, `/api/trash/${page.id}`, { method: "DELETE", headers: clock(stamp + 1) });
    assert.equal(purged.status, 200, purged.text);
    const items = await allChanges(USER_A, 0);
    const found = items.filter((item) => item.kind === "page" && item.id === page.id);
    assert.equal(found.length, 1);
    assert.equal(found[0].deleted, true);
    assert.equal(new Date(found[0].updatedAt).getTime(), stamp + 1);
  });

  test("永久删除后按游标仍能看到这个页", async () => {
    const stamp = Date.UTC(2030, 0, 2, 1);
    const page = await createPage(USER_A, "彻底删掉", clock(stamp));
    const trashed = await send(USER_A, `/api/pages/${page.id}`, { method: "DELETE", headers: clock(stamp + 1) });
    assert.equal(trashed.status, 200, trashed.text);
    const purgeAt = stamp + 2;
    const purged = await send(USER_A, `/api/trash/${page.id}`, { method: "DELETE", headers: clock(purgeAt) });
    assert.equal(purged.status, 200, purged.text);
    const items = await allChanges(USER_A, stamp, 1);
    const found = items.filter((item) => item.kind === "page" && item.id === page.id);
    assert.equal(found.length, 1);
    assert.equal(found[0].deleted, true);
    assert.equal(new Date(found[0].updatedAt).getTime(), purgeAt);
    const other = await allChanges(USER_B, stamp);
    assert.equal(other.some((item) => item.id === page.id), false);
  });

  test("超过 30 天被清掉的页仍出现在增量里", async () => {
    const day = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const stale = await createPage(USER_A, "过期清掉", clock(now - 31 * day));
    const trashed = await send(USER_A, `/api/pages/${stale.id}`, { method: "DELETE", headers: clock(now - 31 * day) });
    assert.equal(trashed.status, 200, trashed.text);
    const fresh = await createPage(USER_A, "还在回收站", clock(now - 29 * day));
    const kept = await send(USER_A, `/api/pages/${fresh.id}`, { method: "DELETE", headers: clock(now - 29 * day) });
    assert.equal(kept.status, 200, kept.text);
    const ran = await send(null, `/__scheduled?cron=${encodeURIComponent("0 3 * * *")}`);
    assert.equal(ran.status, 200, ran.text);
    assert.equal(ran.text, "Ran scheduled event");
    const items = await allChanges(USER_A, 0);
    const gone = items.filter((item) => item.kind === "page" && item.id === stale.id);
    assert.equal(gone.length, 1);
    assert.equal(gone[0].deleted, true);
    const trash = body(await send(USER_A, "/api/trash"));
    assert.equal(trash.pages.some((item) => item.id === fresh.id), true);
    assert.equal(trash.pages.some((item) => item.id === stale.id), false);
    const still = items.find((item) => item.kind === "page" && item.id === fresh.id);
    assert.ok(still);
    assert.equal(still.deleted, true);
  });

  test("since 缺了、负数、非整数都是 400", async () => {
    assertError(await send(USER_A, "/api/changes"), 400, "VALIDATION_ERROR");
    assertError(await send(USER_A, changesPath(-1)), 400, "VALIDATION_ERROR");
    assertError(await send(USER_A, "/api/changes?since=1.5"), 400, "VALIDATION_ERROR");
    assertError(await send(USER_A, "/api/changes?since=1e2"), 400, "VALIDATION_ERROR");
    assertError(await send(USER_A, "/api/changes?since=01"), 400, "VALIDATION_ERROR");
    assertError(await send(USER_A, "/api/changes?since=0&pageSize=0"), 400, "VALIDATION_ERROR");
    assertError(await send(USER_A, "/api/changes?since=0&pageSize=51"), 400, "VALIDATION_ERROR");
    assertError(await send(USER_A, "/api/changes?since=0&pageSize=1.5"), 400, "VALIDATION_ERROR");
  });

  test("未来的 since 得到空数组和 null 游标", async () => {
    const result = await send(USER_A, changesPath(Date.UTC(2099, 0, 1)));
    const parsed = assertFeed(result);
    assert.deepEqual(parsed.changes, []);
    assert.equal(parsed.nextCursor, null);
  });

  test("翻页不会重复同一个 id", async () => {
    const stamp = Date.UTC(2030, 0, 1, 4);
    const first = await createPage(USER_A, "翻页一", clock(stamp));
    const second = await createPage(USER_A, "翻页二", clock(stamp + 1));
    const third = await createPage(USER_A, "翻页三", clock(stamp + 2));
    const items = await allChanges(USER_A, stamp, 1);
    const ids = items.filter((item) => item.kind === "page").map((item) => item.id);
    assert.equal(ids.includes(first.id), true);
    assert.equal(ids.includes(second.id), true);
    assert.equal(ids.includes(third.id), true);
    assert.equal(new Set(ids).size, ids.length);
    const opened = await pageOf(USER_A, stamp, undefined, 1);
    assert.equal(typeof opened.nextCursor, "string");
  });

  test("同一毫秒的多条跨页不漏也不重", async () => {
    const stamp = Date.UTC(2030, 0, 1, 5);
    const page = await createPage(USER_A, "同毫秒页", clock(stamp));
    const blockIds = ["chg-ms-a", "chg-ms-b", "chg-ms-c", "chg-ms-d"];
    await putBlocks(
      USER_A,
      page.id,
      blockIds.map((id, index) => block(id, `a${index}`, "同毫秒")),
      clock(stamp),
    );
    const fileId = await uploadReady(USER_A, "同毫秒.txt", clock(stamp));
    const expected = new Set([...blockIds.map((id) => `block:${id}`), `file:${fileId}`, `page:${page.id}`]);
    const first = await pageOf(USER_A, stamp, undefined, 2);
    assert.equal(first.changes.length, 2);
    assert.equal(typeof first.nextCursor, "string");
    const second = await pageOf(USER_A, stamp, first.nextCursor, 2);
    assert.equal(second.changes.length > 0, true);
    assert.equal(new Date(first.changes[1].updatedAt).getTime(), stamp);
    assert.equal(new Date(second.changes[0].updatedAt).getTime(), stamp);
    const items = await allChanges(USER_A, stamp, 2);
    const keys = items.map(byKey);
    assert.equal(new Set(keys).size, keys.length);
    for (const key of expected) {
      assert.equal(keys.includes(key), true, key);
    }
    const mine = items.filter((item) => expected.has(byKey(item)));
    assert.equal(mine.length, expected.size);
    const kindOrder = { block: 0, file: 1, page: 2 };
    for (let index = 1; index < mine.length; index += 1) {
      const prev = mine[index - 1];
      const curr = mine[index];
      const compared = new Date(prev.updatedAt).getTime() - new Date(curr.updatedAt).getTime()
        || kindOrder[prev.kind] - kindOrder[curr.kind]
        || (prev.id < curr.id ? -1 : prev.id > curr.id ? 1 : 0);
      assert.equal(compared < 0, true);
    }
  });

  test("非法 cursor 是 400", async () => {
    assertError(await send(USER_A, "/api/changes?since=0&cursor=%%%"), 400, "VALIDATION_ERROR");
    assertError(await send(USER_A, "/api/changes?since=0&cursor=not-a-cursor"), 400, "VALIDATION_ERROR");
  });

  test("加了文本属性后宿主页出现在增量里", async () => {
    const stamp = Date.UTC(2030, 0, 1, 6);
    const host = await createPage(USER_A, "属性宿主", clock(stamp));
    const database = await createDatabase(USER_A, host.id);
    const later = stamp + 1000;
    await addProperty(USER_A, database.id, { name: "备注", type: "text" }, clock(later));
    const items = await allChanges(USER_A, later);
    const found = items.find((item) => item.kind === "page" && item.id === host.id);
    assert.ok(found);
    assert.equal(found.deleted, false);
    assert.equal(new Date(found.updatedAt).getTime(), later);
  });

  test("保存视图后宿主页出现在增量里", async () => {
    const stamp = Date.UTC(2030, 0, 1, 7);
    const host = await createPage(USER_A, "视图宿主", clock(stamp));
    const database = await createDatabase(USER_A, host.id);
    const text = await addProperty(USER_A, database.id, { name: "颜色", type: "text" }, clock(stamp));
    const later = stamp + 1000;
    const saved = await send(USER_A, `/api/databases/${database.id}/view`, {
      method: "PUT",
      headers: clock(later),
      body: JSON.stringify({
        filters: [{ propertyId: text.id, operator: "is_empty" }],
        sorts: [],
      }),
    });
    assert.equal(saved.status, 200, saved.text);
    const items = await allChanges(USER_A, later);
    const found = items.find((item) => item.kind === "page" && item.id === host.id);
    assert.ok(found);
    assert.equal(new Date(found.updatedAt).getTime(), later);
  });

  test("双向关联会让两边的宿主页都出现", async () => {
    const stamp = Date.UTC(2030, 0, 1, 8);
    const leftHost = await createPage(USER_A, "左库", clock(stamp));
    const rightHost = await createPage(USER_A, "右库", clock(stamp));
    const left = await createDatabase(USER_A, leftHost.id);
    const right = await createDatabase(USER_A, rightHost.id);
    const later = stamp + 1000;
    const link = await addProperty(
      USER_A,
      left.id,
      { name: "对方", type: "relation", relation: { targetDatabaseId: right.id, twoWay: true } },
      clock(later),
    );
    assert.equal(link.relation.twoWay, true);
    const items = await allChanges(USER_A, later);
    const hosts = items.filter((item) => item.kind === "page" && (item.id === leftHost.id || item.id === rightHost.id));
    assert.deepEqual(hosts.map((item) => item.id).sort(), [leftHost.id, rightHost.id].sort());
    assert.equal(hosts.every((item) => new Date(item.updatedAt).getTime() === later), true);
  });

  test("乙知道甲的页 id 也看不见", async () => {
    const stamp = Date.UTC(2030, 0, 1, 9);
    const page = await createPage(USER_A, TITLE, clock(stamp));
    const raw = await send(USER_B, changesPath(0));
    const parsed = assertFeed(raw);
    assert.equal(parsed.changes.some((item) => item.id === page.id), false);
    assert.equal(raw.text.includes(page.id), false);
    assert.equal(raw.text.includes(TITLE), false);
  });

  test("50 页用户的 since=0 首页在 2 秒内返回 200", async () => {
    for (let index = 0; index < 50; index += 1) {
      await createPage(USER_A, `性能页${index}`);
    }
    const started = performance.now();
    const result = await send(USER_A, changesPath(0));
    const elapsed = performance.now() - started;
    assert.equal(result.status, 200, result.text);
    assert.equal(elapsed < 2000, true, String(elapsed));
    const parsed = assertFeed(result);
    assert.equal(parsed.changes.length > 0, true);
    assert.equal(parsed.changes.length <= 50, true);
  });
});

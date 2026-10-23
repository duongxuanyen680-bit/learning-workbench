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
const DAY = 24 * 60 * 60 * 1000;
const wranglerEnv = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" };

let persistDir;
let worker;

function body(result) {
  return JSON.parse(result.text);
}

function assertError(result, status, code) {
  assert.equal(result.status, status);
  const parsed = body(result);
  assert.equal(parsed.error.code, code);
  assert.equal(typeof parsed.error.message, "string");
  assert.deepEqual(Object.keys(parsed.error).sort(), ["code", "message"]);
  assert.equal(Object.hasOwn(parsed, "stack"), false);
  assert.equal(result.text.includes("D1_ERROR"), false);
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

async function restart() {
  await worker.stop();
  worker = await startWorker();
}

function d1(sql) {
  const stdout = execFileSync(wranglerBin, [
    "d1",
    "execute",
    "workbench",
    "--local",
    "--persist-to",
    persistDir,
    "--json",
    "--command",
    sql,
    "-c",
    "wrangler.jsonc",
  ], { cwd: workerDir, env: wranglerEnv, encoding: "utf8" });
  const parsed = JSON.parse(stdout.slice(stdout.indexOf("[")));
  return parsed[0].results;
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

function clock(ms) {
  return { [CLOCK]: String(ms) };
}

async function create(user, fields, headers) {
  const result = await send(user, "/api/pages", {
    method: "POST",
    headers,
    body: JSON.stringify(fields),
  });
  assert.equal(result.status, 201, result.text);
  return body(result);
}

async function tree(user) {
  const result = await send(user, "/api/pages");
  assert.equal(result.status, 200, result.text);
  return body(result).pages;
}

function idsUnder(pages, parentId) {
  return pages.filter((page) => page.parentId === parentId).map((page) => page.id);
}

describe("pages", { concurrency: false }, () => {
  before(async () => {
    process.chdir(workerDir);
    persistDir = await mkdtemp(path.join(tmpdir(), "workbench-pages-"));
    execFileSync(wranglerBin, [
      "d1",
      "migrations",
      "apply",
      "workbench",
      "--local",
      "--persist-to",
      persistDir,
      "-c",
      "wrangler.jsonc",
    ], { cwd: workerDir, env: wranglerEnv, stdio: "pipe" });
    worker = await startWorker();
  });

  after(async () => {
    if (worker) {
      await worker.stop();
    }
    if (persistDir) {
      await rm(persistDir, { recursive: true, force: true });
    }
  });

  test("新建根页和子页，列表按父页分组且不含已删和别人的页", async () => {
    const rootPage = await create(USER_A, { title: "根", icon: "📘" });
    const child = await create(USER_A, { title: "子", parentId: rootPage.id });
    assert.equal(child.parentId, rootPage.id);
    assert.equal(rootPage.isFavorite, false);
    assert.equal(rootPage.version, 1);
    assert.equal(rootPage.icon, "📘");

    const pages = await tree(USER_A);
    assert.deepEqual(idsUnder(pages, null).filter((id) => id === rootPage.id), [rootPage.id]);
    assert.deepEqual(idsUnder(pages, rootPage.id), [child.id]);

    const hidden = await send(USER_B, "/api/pages");
    assert.equal(hidden.text.includes(rootPage.id), false);
    assert.equal(hidden.text.includes(child.id), false);
    const one = await send(USER_B, `/api/pages/${rootPage.id}`);
    assertError(one, 404, "NOT_FOUND");
  });

  test("父页必须是自己的未删除页", async () => {
    const mine = await create(USER_A, { title: "要有父页" });
    const theirs = await create(USER_B, { title: "乙的页" });
    const missing = await send(USER_A, "/api/pages", {
      method: "POST",
      body: JSON.stringify({ title: "丢", parentId: theirs.id }),
    });
    assertError(missing, 404, "NOT_FOUND");
    const unknown = await send(USER_A, "/api/pages", {
      method: "POST",
      body: JSON.stringify({ title: "丢", parentId: "missing-page" }),
    });
    assertError(unknown, 404, "NOT_FOUND");

    const trashed = await send(USER_A, `/api/pages/${mine.id}`, { method: "DELETE" });
    assert.equal(trashed.status, 200);
    const underTrash = await send(USER_A, "/api/pages", {
      method: "POST",
      body: JSON.stringify({ title: "不该挂上", parentId: mine.id }),
    });
    assertError(underTrash, 404, "NOT_FOUND");
    const pages = await tree(USER_A);
    assert.equal(pages.some((page) => page.title === "不该挂上"), false);
  });

  test("改标题和图标后重新读取仍在", async () => {
    const page = await create(USER_A, { title: "旧标题", icon: "a" });
    const renamed = await send(USER_A, `/api/pages/${page.id}`, {
      method: "PATCH",
      body: JSON.stringify({ title: "新标题" }),
    });
    assert.equal(renamed.status, 200);
    assert.equal(body(renamed).title, "新标题");
    assert.equal(body(renamed).icon, "a");
    assert.equal(body(renamed).version > page.version, true);

    const icon = await send(USER_A, `/api/pages/${page.id}`, {
      method: "PATCH",
      body: JSON.stringify({ icon: null }),
    });
    assert.equal(body(icon).title, "新标题");
    assert.equal(body(icon).icon, null);

    await restart();
    const again = await send(USER_A, `/api/pages/${page.id}`);
    assert.equal(again.status, 200);
    assert.equal(body(again).title, "新标题");
    assert.equal(body(again).icon, null);
  });

  test("标题、图标、id 和页大小的边界被拒绝且不写入", async () => {
    const kept = await create(USER_A, { title: "边界前" });
    const longTitle = "字".repeat(2001);
    const tooLong = await send(USER_A, "/api/pages", {
      method: "POST",
      body: JSON.stringify({ title: longTitle }),
    });
    assertError(tooLong, 400, "VALIDATION_ERROR");
    const maxTitle = await create(USER_A, { title: "字".repeat(2000) });
    assert.equal(maxTitle.title, "字".repeat(2000));

    const emoji = "📘";
    const bigIcon = await send(USER_A, "/api/pages", {
      method: "POST",
      body: JSON.stringify({ title: "图标", icon: emoji.repeat(33) }),
    });
    assertError(bigIcon, 400, "VALIDATION_ERROR");
    const okIcon = await create(USER_A, { title: "图标可以", icon: emoji.repeat(32) });
    assert.equal(okIcon.icon, emoji.repeat(32));

    const empty = await create(USER_A, { title: "" });
    assert.equal(empty.title, "");
    const missingTitle = await send(USER_A, "/api/pages", {
      method: "POST",
      body: JSON.stringify({ icon: "a" }),
    });
    assertError(missingTitle, 400, "VALIDATION_ERROR");
    const badTitle = await send(USER_A, "/api/pages", {
      method: "POST",
      body: JSON.stringify({ title: 1 }),
    });
    assertError(badTitle, 400, "VALIDATION_ERROR");
    const broken = await send(USER_A, "/api/pages", { method: "POST", body: "{" });
    assertError(broken, 400, "VALIDATION_ERROR");
    const badId = await send(USER_A, "/api/pages/bad%20id");
    assertError(badId, 400, "VALIDATION_ERROR");
    const emptyPatch = await send(USER_A, `/api/pages/${kept.id}`, {
      method: "PATCH",
      body: JSON.stringify({}),
    });
    assertError(emptyPatch, 400, "VALIDATION_ERROR");
    const tooBig = await send(USER_A, "/api/pages?pageSize=51");
    assertError(tooBig, 400, "VALIDATION_ERROR");
    const badCursor = await send(USER_A, "/api/pages?cursor=!!!!");
    assertError(badCursor, 400, "VALIDATION_ERROR");

    const pages = await tree(USER_A);
    assert.equal(pages.some((page) => page.title === longTitle), false);
    assert.equal(pages.some((page) => page.title === "图标"), false);
    const still = pages.find((page) => page.id === kept.id);
    assert.equal(still.title, "边界前");
  });

  test("移动后重新读取，兄弟顺序不变", async () => {
    const parent = await create(USER_A, { title: "排序父" });
    const first = await create(USER_A, { title: "一", parentId: parent.id });
    const second = await create(USER_A, { title: "二", parentId: parent.id });
    const third = await create(USER_A, { title: "三", parentId: parent.id });
    assert.deepEqual(idsUnder(await tree(USER_A), parent.id), [first.id, second.id, third.id]);

    const moved = await send(USER_A, `/api/pages/${third.id}/move`, {
      method: "POST",
      body: JSON.stringify({ parentId: parent.id, beforeId: first.id }),
    });
    assert.equal(moved.status, 200);
    assert.equal(body(moved).parentId, parent.id);
    await restart();
    assert.deepEqual(idsUnder(await tree(USER_A), parent.id), [third.id, first.id, second.id]);

    const other = await create(USER_A, { title: "另一父" });
    const appended = await send(USER_A, `/api/pages/${first.id}/move`, {
      method: "POST",
      body: JSON.stringify({ parentId: other.id, beforeId: null }),
    });
    assert.equal(appended.status, 200);
    assert.deepEqual(idsUnder(await tree(USER_A), other.id), [first.id]);
    assert.deepEqual(idsUnder(await tree(USER_A), parent.id), [third.id, second.id]);
  });

  test("不能把页移到自己、后代或别人的页下", async () => {
    const parent = await create(USER_A, { title: "循环父" });
    const child = await create(USER_A, { title: "循环子", parentId: parent.id });
    const grand = await create(USER_A, { title: "循环孙", parentId: child.id });
    const theirs = await create(USER_B, { title: "乙父" });

    const intoSelf = await send(USER_A, `/api/pages/${parent.id}/move`, {
      method: "POST",
      body: JSON.stringify({ parentId: parent.id, beforeId: null }),
    });
    assertError(intoSelf, 409, "CONFLICT");
    const intoChild = await send(USER_A, `/api/pages/${parent.id}/move`, {
      method: "POST",
      body: JSON.stringify({ parentId: child.id, beforeId: null }),
    });
    assertError(intoChild, 409, "CONFLICT");
    const intoGrand = await send(USER_A, `/api/pages/${parent.id}/move`, {
      method: "POST",
      body: JSON.stringify({ parentId: grand.id, beforeId: null }),
    });
    assertError(intoGrand, 409, "CONFLICT");
    const intoTheirs = await send(USER_A, `/api/pages/${parent.id}/move`, {
      method: "POST",
      body: JSON.stringify({ parentId: theirs.id, beforeId: null }),
    });
    assertError(intoTheirs, 404, "NOT_FOUND");
    const moveTheirs = await send(USER_A, `/api/pages/${theirs.id}/move`, {
      method: "POST",
      body: JSON.stringify({ parentId: null, beforeId: null }),
    });
    assertError(moveTheirs, 404, "NOT_FOUND");

    const pages = await tree(USER_A);
    assert.equal(pages.find((page) => page.id === parent.id).parentId, null);
    assert.equal(pages.find((page) => page.id === child.id).parentId, parent.id);
    assert.equal(pages.find((page) => page.id === grand.id).parentId, child.id);
    const other = await tree(USER_B);
    assert.equal(other.find((page) => page.id === theirs.id).parentId, null);
  });

  test("收藏、取消和收藏区顺序在重新读取后不变", async () => {
    const first = await create(USER_A, { title: "藏一" });
    const second = await create(USER_A, { title: "藏二" });
    const third = await create(USER_A, { title: "藏三" });
    const wanted = [first.id, second.id, third.id];
    async function favoriteIds() {
      const listed = await send(USER_A, "/api/favorites");
      assert.equal(listed.status, 200);
      return body(listed).pages.map((page) => page.id).filter((id) => wanted.includes(id));
    }

    assert.equal((await send(USER_A, `/api/pages/${first.id}/favorite`, { method: "POST", body: "{}" })).status, 200);
    await send(USER_A, `/api/pages/${second.id}/favorite`, { method: "POST" });
    await send(USER_A, `/api/pages/${third.id}/favorite`, { method: "POST" });
    assert.deepEqual(await favoriteIds(), wanted);

    const reordered = await send(USER_A, `/api/pages/${third.id}/favorite`, {
      method: "POST",
      body: JSON.stringify({ beforeId: first.id }),
    });
    assert.equal(body(reordered).isFavorite, true);
    await restart();
    assert.deepEqual(await favoriteIds(), [third.id, first.id, second.id]);

    const removed = await send(USER_A, `/api/pages/${first.id}/favorite`, { method: "DELETE" });
    assert.equal(body(removed).isFavorite, false);
    assert.deepEqual(await favoriteIds(), [third.id, second.id]);
    const treePage = (await tree(USER_A)).find((page) => page.id === first.id);
    assert.equal(treePage.isFavorite, false);

    const theirFavorite = await send(USER_A, `/api/pages/${(await create(USER_B, { title: "乙藏" })).id}/favorite`, {
      method: "POST",
      body: "{}",
    });
    assertError(theirFavorite, 404, "NOT_FOUND");
    const bFavorites = await send(USER_B, "/api/favorites");
    assert.equal(bFavorites.text.includes(third.id), false);
  });

  test("删除父页把子页一起放进垃圾箱，只列出删除根，恢复后子页仍挂在父页下", async () => {
    const parent = await create(USER_A, { title: "删父" });
    const child = await create(USER_A, { title: "删子", parentId: parent.id });
    const grand = await create(USER_A, { title: "删孙", parentId: child.id });
    const removed = await send(USER_A, `/api/pages/${parent.id}`, { method: "DELETE" });
    assert.deepEqual(body(removed), { id: parent.id, deleted: true });

    const live = await tree(USER_A);
    assert.equal(live.some((page) => page.id === parent.id || page.id === child.id || page.id === grand.id), false);
    assertError(await send(USER_A, `/api/pages/${child.id}`), 404, "NOT_FOUND");

    const trash = body(await send(USER_A, "/api/trash")).pages;
    assert.equal(trash.some((page) => page.id === parent.id), true);
    assert.equal(trash.some((page) => page.id === child.id || page.id === grand.id), false);
    assertError(await send(USER_A, `/api/trash/${child.id}`, { method: "DELETE" }), 404, "NOT_FOUND");

    const restored = await send(USER_A, `/api/trash/${parent.id}/restore`, { method: "POST" });
    assert.equal(restored.status, 200);
    assert.equal(body(restored).id, parent.id);
    assert.equal(body(restored).parentId, null);
    const pages = await tree(USER_A);
    assert.equal(pages.find((page) => page.id === child.id).parentId, parent.id);
    assert.equal(pages.find((page) => page.id === grand.id).parentId, child.id);
    assert.equal(body(await send(USER_A, "/api/trash")).pages.some((page) => page.id === parent.id), false);
  });

  test("原父页还在就留在下面，在垃圾箱或已经不在时挂到根", async () => {
    const keeper = await create(USER_A, { title: "还在的父" });
    const onlyChild = await create(USER_A, { title: "单独删的子", parentId: keeper.id });
    assert.equal((await send(USER_A, `/api/pages/${onlyChild.id}`, { method: "DELETE" })).status, 200);
    const keptParent = await send(USER_A, `/api/trash/${onlyChild.id}/restore`, { method: "POST" });
    assert.equal(body(keptParent).parentId, keeper.id);
    assert.equal((await tree(USER_A)).find((page) => page.id === onlyChild.id).parentId, keeper.id);

    const parent = await create(USER_A, { title: "原父" });
    const boxed = await create(USER_A, { title: "先删的子", parentId: parent.id });
    const kept = await create(USER_A, { title: "稍后一起删的子", parentId: parent.id });
    assert.equal((await send(USER_A, `/api/pages/${boxed.id}`, { method: "DELETE" })).status, 200);
    assert.equal((await send(USER_A, `/api/pages/${parent.id}`, { method: "DELETE" })).status, 200);

    const trash = body(await send(USER_A, "/api/trash")).pages;
    assert.equal(trash.some((page) => page.id === boxed.id), true);
    assert.equal(trash.some((page) => page.id === parent.id), true);
    assert.equal(trash.some((page) => page.id === kept.id), false);

    const restoredChild = await send(USER_A, `/api/trash/${boxed.id}/restore`, { method: "POST" });
    assert.equal(body(restoredChild).parentId, null);
    assert.equal((await tree(USER_A)).find((page) => page.id === boxed.id).parentId, null);

    const orphan = await create(USER_A, { title: "父被清掉的子" });
    const holder = await create(USER_A, { title: "会被清掉的父" });
    const moved = await send(USER_A, `/api/pages/${orphan.id}/move`, {
      method: "POST",
      body: JSON.stringify({ parentId: holder.id, beforeId: null }),
    });
    assert.equal(body(moved).parentId, holder.id);
    await send(USER_A, `/api/pages/${orphan.id}`, { method: "DELETE" });
    await send(USER_A, `/api/pages/${holder.id}`, { method: "DELETE" });
    const purged = await send(USER_A, `/api/trash/${holder.id}`, { method: "DELETE" });
    assert.deepEqual(body(purged), { id: holder.id, deleted: true });
    const restored = await send(USER_A, `/api/trash/${orphan.id}/restore`, { method: "POST" });
    assert.equal(body(restored).parentId, null);
    assertError(await send(USER_A, `/api/pages/${holder.id}`), 404, "NOT_FOUND");
  });

  test("彻底删除整棵子树，连块一起删掉", async () => {
    const parent = await create(USER_A, { title: "清父" });
    const child = await create(USER_A, { title: "清子", parentId: parent.id });
    await send(USER_A, `/api/pages/${parent.id}`, { method: "DELETE" });
    await worker.stop();
    d1(`INSERT INTO blocks (user_id, id, page_id, position, type, content_json) VALUES ('usr_test_a', 'blk-${parent.id}', '${parent.id}', 0, 'paragraph', '{}')`);
    d1(`INSERT INTO blocks (user_id, id, page_id, position, type, content_json) VALUES ('usr_test_a', 'blk-${child.id}', '${child.id}', 0, 'paragraph', '{}')`);
    d1(`INSERT INTO files (user_id, id, byte_count, content_type, r2_key, status, page_id) VALUES ('usr_test_a', 'file-${child.id}', 1, 'text/plain', 'r2-${child.id}', 'ready', '${child.id}')`);
    d1(`INSERT INTO files (user_id, id, byte_count, content_type, r2_key, status) VALUES ('usr_test_a', 'file-keep-${parent.id}', 1, 'text/plain', 'r2-keep-${parent.id}', 'ready')`);
    worker = await startWorker();

    const purged = await send(USER_A, `/api/trash/${parent.id}`, { method: "DELETE" });
    assert.deepEqual(body(purged), { id: parent.id, deleted: true });
    assertError(await send(USER_A, `/api/pages/${parent.id}`), 404, "NOT_FOUND");
    assertError(await send(USER_A, `/api/pages/${child.id}`), 404, "NOT_FOUND");
    assert.equal(body(await send(USER_A, "/api/trash")).pages.some((page) => page.id === parent.id), false);
    await worker.stop();
    assert.deepEqual(d1(`SELECT id FROM blocks WHERE id IN ('blk-${parent.id}', 'blk-${child.id}')`), []);
    assert.deepEqual(d1(`SELECT id FROM files WHERE id = 'file-${child.id}'`), []);
    assert.deepEqual(d1(`SELECT id FROM files WHERE id = 'file-keep-${parent.id}'`), [{ id: `file-keep-${parent.id}` }]);
    assert.deepEqual(d1(`SELECT id FROM pages WHERE id IN ('${parent.id}', '${child.id}')`), []);
    worker = await startWorker();
    assertError(await send(USER_A, `/api/trash/${parent.id}`, { method: "DELETE" }), 404, "NOT_FOUND");
  });

  test("A 读改移删恢复彻底删除 B 的页都是 404，B 的页还在", async () => {
    const page = await create(USER_B, { title: "乙独占", icon: "乙" });
    assertError(await send(USER_A, `/api/pages/${page.id}`), 404, "NOT_FOUND");
    assertError(await send(USER_A, `/api/pages/${page.id}`, {
      method: "PATCH",
      body: JSON.stringify({ title: "被改" }),
    }), 404, "NOT_FOUND");
    const own = await create(USER_A, { title: "甲的页" });
    assertError(await send(USER_A, `/api/pages/${own.id}/move`, {
      method: "POST",
      body: JSON.stringify({ parentId: page.id, beforeId: null }),
    }), 404, "NOT_FOUND");
    assert.equal((await tree(USER_A)).find((item) => item.id === own.id).parentId, null);
    assertError(await send(USER_A, `/api/pages/${page.id}`, { method: "DELETE" }), 404, "NOT_FOUND");
    assert.equal((await tree(USER_B)).find((item) => item.id === page.id).title, "乙独占");

    await send(USER_B, `/api/pages/${page.id}`, { method: "DELETE" });
    assertError(await send(USER_A, `/api/trash/${page.id}/restore`, { method: "POST" }), 404, "NOT_FOUND");
    assert.equal(body(await send(USER_B, "/api/trash")).pages.some((item) => item.id === page.id), true);
    assertError(await send(USER_A, `/api/trash/${page.id}`, { method: "DELETE" }), 404, "NOT_FOUND");
    const restored = await send(USER_B, `/api/trash/${page.id}/restore`, { method: "POST" });
    assert.equal(body(restored).title, "乙独占");
    assert.equal(body(restored).icon, "乙");
  });

  test("垃圾超过 30 天才清理，另一个用户的时钟清不掉这一份", async () => {
    const origin = Date.UTC(2026, 9, 23, 12);
    const recent = await create(USER_A, { title: "二十九天" }, clock(origin));
    await send(USER_A, `/api/pages/${recent.id}`, { method: "DELETE", headers: clock(origin) });
    const exact = await create(USER_A, { title: "恰好三十天" }, clock(origin));
    await send(USER_A, `/api/pages/${exact.id}`, { method: "DELETE", headers: clock(origin) });
    const stale = await create(USER_A, { title: "三十一天" }, clock(origin - 31 * DAY));
    await send(USER_A, `/api/pages/${stale.id}`, { method: "DELETE", headers: clock(origin - 31 * DAY) });

    const other = await send(USER_B, "/api/trash", { headers: clock(origin + 31 * DAY) });
    assert.equal(other.status, 200);
    const beforePurge = body(await send(USER_A, "/api/trash", { headers: clock(origin - 2 * DAY) })).pages.map((page) => page.id);
    assert.equal(beforePurge.includes(recent.id), true);
    assert.equal(beforePurge.includes(exact.id), true);
    assert.equal(beforePurge.includes(stale.id), true);

    const at29 = body(await send(USER_A, "/api/trash", { headers: clock(origin + 29 * DAY) })).pages.map((page) => page.id);
    assert.equal(at29.includes(recent.id), true);
    assert.equal(at29.includes(exact.id), true);
    assert.equal(at29.includes(stale.id), false);

    const at30 = body(await send(USER_A, "/api/trash", { headers: clock(origin + 30 * DAY) })).pages.map((page) => page.id);
    assert.equal(at30.includes(recent.id), true);
    assert.equal(at30.includes(exact.id), true);

    const at31 = body(await send(USER_A, "/api/trash", { headers: clock(origin + 31 * DAY) })).pages.map((page) => page.id);
    assert.equal(at31.includes(recent.id), false);
    assert.equal(at31.includes(exact.id), false);
    assertError(await send(USER_A, `/api/pages/${recent.id}`), 404, "NOT_FOUND");
    assertError(await send(USER_A, `/api/trash/${recent.id}/restore`, { method: "POST" }), 404, "NOT_FOUND");
  });

  test("列表游标翻页不重复也不漏", async () => {
    const parent = await create(USER_A, { title: "分页父" });
    const first = await create(USER_A, { title: "页一", parentId: parent.id });
    const second = await create(USER_A, { title: "页二", parentId: parent.id });
    const seen = [];
    let cursor = null;
    for (let index = 0; index < 200; index += 1) {
      const path = cursor === null ? "/api/pages?pageSize=1" : `/api/pages?pageSize=1&cursor=${encodeURIComponent(cursor)}`;
      const result = await send(USER_A, path);
      assert.equal(result.status, 200);
      const parsed = body(result);
      assert.equal(parsed.pages.length <= 1, true);
      seen.push(...parsed.pages.map((page) => page.id));
      cursor = parsed.nextCursor;
      if (cursor === null) {
        break;
      }
    }
    assert.equal(cursor, null);
    assert.equal(new Set(seen).size, seen.length);
    assert.equal(seen.includes(parent.id), true);
    assert.equal(seen.includes(first.id), true);
    assert.equal(seen.includes(second.id), true);
    assert.ok(seen.indexOf(first.id) < seen.indexOf(second.id));
  });

  test("定时任务清掉超过 30 天的页和它的块、文件，29 天的还在", async () => {
    const now = Date.now();
    const stale = await create(USER_A, { title: "定时过期" }, clock(now - 31 * DAY));
    await send(USER_A, `/api/pages/${stale.id}`, { method: "DELETE", headers: clock(now - 31 * DAY) });
    const fresh = await create(USER_A, { title: "定时还新" }, clock(now - 29 * DAY));
    await send(USER_A, `/api/pages/${fresh.id}`, { method: "DELETE", headers: clock(now - 29 * DAY) });
    const other = await create(USER_B, { title: "乙的过期" }, clock(now - 31 * DAY));
    await send(USER_B, `/api/pages/${other.id}`, { method: "DELETE", headers: clock(now - 31 * DAY) });
    await worker.stop();
    d1(`INSERT INTO blocks (user_id, id, page_id, position, type, content_json) VALUES ('usr_test_a', 'blk-cron-${stale.id}', '${stale.id}', 0, 'paragraph', '{}')`);
    d1(`INSERT INTO files (user_id, id, byte_count, content_type, r2_key, status, page_id) VALUES ('usr_test_a', 'file-cron-${stale.id}', 1, 'text/plain', 'r2-cron-${stale.id}', 'ready', '${stale.id}')`);
    worker = await startWorker();

    const ran = await send(null, `/__scheduled?cron=${encodeURIComponent("0 3 * * *")}`);
    assert.equal(ran.status, 200);
    assert.equal(ran.text, "Ran scheduled event");
    await worker.stop();
    assert.deepEqual(d1(`SELECT id FROM pages WHERE id IN ('${stale.id}', '${other.id}')`), []);
    assert.deepEqual(d1(`SELECT id FROM blocks WHERE id = 'blk-cron-${stale.id}'`), []);
    assert.deepEqual(d1(`SELECT id FROM files WHERE id = 'file-cron-${stale.id}'`), []);
    assert.deepEqual(d1(`SELECT id FROM pages WHERE id = '${fresh.id}'`), [{ id: fresh.id }]);
    worker = await startWorker();
    const trash = body(await send(USER_A, "/api/trash")).pages.map((page) => page.id);
    assert.equal(trash.includes(fresh.id), true);
    assert.equal(trash.includes(stale.id), false);
  });
});

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startLocalWorker } from "../scripts/local-worker.mjs";
import { applyLocalMigrations, queryLocalSql } from "../scripts/local-sql.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const USER_A = "usr_test_a";
const USER_B = "usr_test_b";
const HEADER = "x-workbench-test-user";
const CLOCK = "x-workbench-test-now";

let persistDir;
let worker;
let previousDir;

function body(result) {
  return JSON.parse(result.text);
}

function assertError(result, status, code, message) {
  assert.equal(result.status, status, result.text);
  const parsed = body(result);
  assert.equal(parsed.error.code, code);
  if (message !== undefined) {
    assert.equal(parsed.error.message, message);
  } else {
    assert.equal(typeof parsed.error.message, "string");
  }
  assert.deepEqual(Object.keys(parsed.error).sort(), ["code", "message"]);
  assert.equal(Object.hasOwn(parsed, "stack"), false);
  assert.equal(result.text.includes("D1_ERROR"), false);
}

async function startWorker() {
  return startLocalWorker({ persistDir });
}

async function send(user, pathname, options = {}) {
  const headers = new Headers(options.headers);
  if (user) {
    headers.set(HEADER, user);
  }
  const response = await fetch(`${worker.origin}${pathname}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body,
  });
  return { status: response.status, text: await response.text() };
}

async function createPage(user, fields = {}) {
  const result = await send(user, "/api/pages", {
    method: "POST",
    body: JSON.stringify({ title: "页", ...fields }),
  });
  assert.equal(result.status, 201, result.text);
  return body(result);
}

function block(fields) {
  return {
    parentBlockId: null,
    sortKey: "a0",
    type: "paragraph",
    props: {},
    content: "",
    baseVersion: null,
    ...fields,
  };
}

function diff(upserts, deletes = []) {
  return JSON.stringify({ upserts, deletes });
}

async function put(user, pageId, upserts, deletes, headers) {
  return send(user, `/api/pages/${pageId}/blocks`, {
    method: "PUT",
    headers,
    body: diff(upserts, deletes),
  });
}

async function listed(user, pageId, query = "") {
  const result = await send(user, `/api/pages/${pageId}/blocks${query}`);
  assert.equal(result.status, 200, result.text);
  return body(result);
}

function byId(blocks) {
  return new Map(blocks.map((item) => [item.id, item]));
}

function storedBytes(content) {
  return new TextEncoder().encode(JSON.stringify({ props: {}, content })).byteLength;
}

describe("blocks", { concurrency: false }, () => {
  before(async () => {
    previousDir = process.cwd();
    persistDir = await mkdtemp(path.join(tmpdir(), "workbench-blocks-"));
    applyLocalMigrations(persistDir);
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

  test("三层嵌套一次写入后再读，标题、待办和表格原文还在", async () => {
    const page = await createPage(USER_A, { title: "嵌套" });
    const when = 1_700_000_000_000;
    const root = block({
      id: "blk-root",
      type: "heading",
      props: { level: 1 },
      content: [{ type: "text", text: "标题", styles: {} }],
    });
    const child = block({
      id: "blk-child",
      parentBlockId: "blk-root",
      sortKey: "a1",
      type: "checkListItem",
      props: { checked: true },
      content: [{ type: "text", text: "已完成", styles: {} }],
    });
    const grand = block({
      id: "blk-grand",
      parentBlockId: "blk-child",
      sortKey: "a2",
      type: "table",
      props: {},
      content: { rows: [[{ type: "text", text: "单元格", styles: {} }]] },
    });
    const saved = await put(USER_A, page.id, [root, child, grand], [], { [CLOCK]: String(when) });
    assert.equal(saved.status, 200, saved.text);
    const written = body(saved).blocks;
    assert.equal(written.length, 3);
    for (const item of written) {
      assert.equal(item.version, 1);
      assert.equal(item.updatedAt, new Date(when).toISOString());
    }

    const pageBlocks = await listed(USER_A, page.id);
    assert.equal(pageBlocks.nextCursor, null);
    const found = byId(pageBlocks.blocks);
    assert.equal(found.size, 3);
    assert.equal(found.get("blk-root").parentBlockId, null);
    assert.equal(found.get("blk-root").type, "heading");
    assert.deepEqual(found.get("blk-root").props, { level: 1 });
    assert.deepEqual(found.get("blk-root").content, root.content);
    assert.equal(found.get("blk-child").parentBlockId, "blk-root");
    assert.equal(found.get("blk-child").type, "checkListItem");
    assert.deepEqual(found.get("blk-child").props, { checked: true });
    assert.deepEqual(found.get("blk-child").content, child.content);
    assert.equal(found.get("blk-grand").parentBlockId, "blk-child");
    assert.equal(found.get("blk-grand").type, "table");
    assert.deepEqual(found.get("blk-grand").content, grand.content);
    assert.deepEqual(
      pageBlocks.blocks.map((item) => item.id),
      ["blk-root", "blk-grand", "blk-child"],
    );
  });

  test("单块超过 32KB 被拒绝，同一次里合法的块也不会留下", async () => {
    const page = await createPage(USER_A);
    let fill = "";
    while (storedBytes(fill) < 32768) {
      fill += "x";
    }
    while (storedBytes(fill) > 32768) {
      fill = fill.slice(0, -1);
    }
    assert.equal(storedBytes(fill), 32768);
    const fitted = await put(USER_A, page.id, [block({ id: "blk-fit", content: fill })]);
    assert.equal(fitted.status, 200, fitted.text);
    const kept = await listed(USER_A, page.id);
    assert.equal(kept.blocks.length, 1);
    assert.equal(kept.blocks[0].content, fill);

    const over = `${fill}y`;
    assert.ok(storedBytes(over) > 32768);
    const denied = await put(USER_A, page.id, [
      block({ id: "blk-half", content: over }),
      block({ id: "blk-sibling", sortKey: "a1", content: "should-not-land" }),
    ]);
    assertError(denied, 400, "VALIDATION_ERROR", "Block is larger than 32KB");
    const afterDeny = await listed(USER_A, page.id);
    assert.deepEqual(
      afterDeny.blocks.map((item) => item.id),
      ["blk-fit"],
    );
    assert.equal(afterDeny.blocks[0].content, fill);
    assert.equal(JSON.stringify(afterDeny).includes("should-not-land"), false);
    assert.equal(JSON.stringify(afterDeny).includes("blk-half"), false);
  });

  test("超过记录接口 32KB 上限、但每块仍小于 32KB 的 diff 可以写入", async () => {
    const page = await createPage(USER_A);
    const chunk = "k".repeat(20000);
    const saved = await put(USER_A, page.id, [
      block({ id: "blk-wide-a", content: chunk }),
      block({ id: "blk-wide-b", sortKey: "a1", content: chunk }),
    ]);
    assert.equal(saved.status, 200, saved.text);
    const found = byId((await listed(USER_A, page.id)).blocks);
    assert.equal(found.get("blk-wide-a").content, chunk);
    assert.equal(found.get("blk-wide-b").content, chunk);
  });

  test("过期 baseVersion 返回 409，旧正文还在", async () => {
    const page = await createPage(USER_A);
    const created = await put(USER_A, page.id, [block({ id: "blk-edit", content: "第一版" })]);
    assert.equal(created.status, 200, created.text);
    const updated = await put(USER_A, page.id, [block({ id: "blk-edit", content: "第二版", baseVersion: 1 })]);
    assert.equal(updated.status, 200, updated.text);
    assert.equal(body(updated).blocks[0].version, 2);
    assert.equal(body(updated).blocks[0].content, "第二版");

    const stale = await put(USER_A, page.id, [block({ id: "blk-edit", content: "过期写入", baseVersion: 1 })]);
    assertError(stale, 409, "CONFLICT", "Block version conflict");
    const found = await listed(USER_A, page.id);
    assert.equal(found.blocks.length, 1);
    assert.equal(found.blocks[0].content, "第二版");
    assert.equal(found.blocks[0].version, 2);
  });

  test("同一 diff 里一条合法一条过期时，合法的那条也不留下", async () => {
    const page = await createPage(USER_A);
    const created = await put(USER_A, page.id, [
      block({ id: "blk-left", content: "左旧" }),
      block({ id: "blk-right", sortKey: "a1", content: "右旧" }),
    ]);
    assert.equal(created.status, 200, created.text);
    const mixed = await put(USER_A, page.id, [
      block({ id: "blk-left", content: "左新", baseVersion: 1 }),
      block({ id: "blk-right", sortKey: "a1", content: "右新", baseVersion: 0 }),
    ]);
    assertError(mixed, 409, "CONFLICT", "Block version conflict");
    const found = byId((await listed(USER_A, page.id)).blocks);
    assert.equal(found.get("blk-left").content, "左旧");
    assert.equal(found.get("blk-right").content, "右旧");
    assert.equal(found.get("blk-left").version, 1);
    assert.equal(found.get("blk-right").version, 1);
  });

  test("别人的页不能读也不能写，别人的块 id 也不能占", async () => {
    const page = await createPage(USER_A);
    const created = await put(USER_A, page.id, [block({ id: "blk-owned", content: "只属于甲" })]);
    assert.equal(created.status, 200, created.text);

    const read = await send(USER_B, `/api/pages/${page.id}/blocks`);
    assertError(read, 404, "NOT_FOUND");
    const write = await put(USER_B, page.id, [block({ id: "blk-owned", content: "乙写入", baseVersion: 1 })]);
    assertError(write, 404, "NOT_FOUND");
    const mine = await createPage(USER_B);
    const stolen = await put(USER_B, mine.id, [block({ id: "blk-owned", content: "占 id" })]);
    assertError(stolen, 404, "NOT_FOUND");

    const kept = await listed(USER_A, page.id);
    assert.equal(kept.blocks.length, 1);
    assert.equal(kept.blocks[0].content, "只属于甲");
    assert.equal(kept.blocks[0].version, 1);
    const other = await listed(USER_B, mine.id);
    assert.deepEqual(other.blocks, []);
  });

  test("06 本地整组写入、复制和删除，冲突和中途失败都不改变旧版本", async () => {
    const headers = { "x-workbench-atomic": "1" };
    const countBlocks = (id) => queryLocalSql(persistDir,
      `SELECT count(*) AS n FROM blocks WHERE page_id = '${id}' AND deleted_at IS NULL`)[0].n;
    for (const n of [49, 50, 51, 500]) {
      const page = await createPage(USER_A, { title: `大页${n}` });
      const rows = Array.from({ length: n }, (_, i) => block({
        id: `bulk-${n}-${i}`, content: `旧${i}`, parentBlockId: i ? `bulk-${n}-0` : null,
      }));
      const result = await put(USER_A, page.id, rows, [], headers);
      assert.equal(result.status, 200, result.text);
      assert.equal(countBlocks(page.id), n);
      const duplicate = () => send(USER_A, `/api/pages/${page.id}/duplicate`, { method: "POST" });
      const copied = await duplicate();
      assert.equal(copied.status, 201, copied.text);
      const copy = body(copied);
      assert.equal(countBlocks(copy.id), n);
      const newer = rows.map((item) => ({ ...item, content: "新", baseVersion: 1 }));
      const stale = newer.with(-1, { ...newer.at(-1), baseVersion: 0 });
      assertError(await put(USER_A, page.id, stale, [], headers), 409, "CONFLICT");
      queryLocalSql(persistDir, `CREATE TRIGGER fail_half BEFORE UPDATE ON blocks WHEN OLD.id = '${rows[Math.floor(n/2)].id}'
        BEGIN SELECT RAISE(ABORT, 'simulated failure'); END`);
      try {
        assert.ok((await put(USER_A, page.id, newer, [], headers)).status >= 400);
      } finally {
        queryLocalSql(persistDir, "DROP TRIGGER fail_half");
      }
      assert.equal(queryLocalSql(persistDir, `SELECT count(*) AS n FROM blocks WHERE page_id = '${page.id}' AND version = 1`)[0].n, n);
      const removed = await put(USER_A, page.id, [], rows.map(({ id }) => ({ id, baseVersion: 1 })), headers);
      assert.equal(removed.status, 200, removed.text);
      assert.equal(countBlocks(page.id), 0);
      assert.equal(countBlocks(copy.id), n);
    }
  });

  test("空 diff、第 51 个操作、非法类型和非法排序键都是 400", async () => {
    const page = await createPage(USER_A);
    const empty = await put(USER_A, page.id, []);
    assertError(empty, 400, "VALIDATION_ERROR", "Block diff is empty");

    const tooMany = Array.from({ length: 51 }, (_, index) => block({ id: `blk-extra-${index}`, content: "x" }));
    const overflow = await put(USER_A, page.id, tooMany);
    assertError(overflow, 400, "VALIDATION_ERROR", "Block diff has more than 50 operations");

    const badType = await put(USER_A, page.id, [block({ id: "blk-image", type: "image" })]);
    assertError(badType, 400, "VALIDATION_ERROR", "Invalid block type");

    const badKey = await put(USER_A, page.id, [block({ id: "blk-key", sortKey: "!!!" })]);
    assertError(badKey, 400, "VALIDATION_ERROR", "Invalid sort key");

    const broken = await send(USER_A, `/api/pages/${page.id}/blocks`, { method: "PUT", body: "{" });
    assertError(broken, 400, "VALIDATION_ERROR", "Block diff must be JSON");

    const huge = await send(USER_A, `/api/pages/${page.id}/blocks`, {
      method: "PUT",
      body: "x".repeat(2_000_001),
    });
    assertError(huge, 400, "VALIDATION_ERROR", "Block diff is too large");

    const found = await listed(USER_A, page.id);
    assert.deepEqual(found.blocks, []);
  });

  test("块列表按父块、排序键和 id 游标分页", async () => {
    const page = await createPage(USER_A);
    const saved = await put(USER_A, page.id, [
      block({ id: "blk-b", sortKey: "a1", content: "b" }),
      block({ id: "blk-a", sortKey: "a0", content: "a" }),
    ]);
    assert.equal(saved.status, 200, saved.text);

    const first = await listed(USER_A, page.id, "?pageSize=1");
    assert.equal(first.blocks.length, 1);
    assert.equal(first.blocks[0].id, "blk-a");
    assert.equal(typeof first.nextCursor, "string");

    const second = await listed(
      USER_A,
      page.id,
      `?pageSize=1&cursor=${encodeURIComponent(first.nextCursor)}`,
    );
    assert.equal(second.blocks.length, 1);
    assert.equal(second.blocks[0].id, "blk-b");
    assert.equal(second.nextCursor, null);

    const tooBig = await send(USER_A, `/api/pages/${page.id}/blocks?pageSize=51`);
    assertError(tooBig, 400, "VALIDATION_ERROR");
    const badCursor = await send(USER_A, `/api/pages/${page.id}/blocks?cursor=%%%`);
    assertError(badCursor, 400, "VALIDATION_ERROR");
  });

  test("长排序键翻页时，下一页游标还能读到后一块", async () => {
    const page = await createPage(USER_A);
    const longId = "k".repeat(80);
    const sortKey = `a0${"b".repeat(198)}`;
    const saved = await put(USER_A, page.id, [
      block({ id: longId, sortKey, content: "长" }),
      block({ id: "blk-after-long", sortKey: "a1", content: "后" }),
    ]);
    assert.equal(saved.status, 200, saved.text);

    const first = await listed(USER_A, page.id, "?pageSize=1");
    assert.equal(first.blocks.length, 1);
    assert.equal(first.blocks[0].id, longId);
    assert.equal(first.blocks[0].content, "长");
    assert.equal(first.nextCursor.length > 256, true);

    const second = await listed(
      USER_A,
      page.id,
      `?pageSize=1&cursor=${encodeURIComponent(first.nextCursor)}`,
    );
    assert.equal(second.blocks.length, 1);
    assert.equal(second.blocks[0].id, "blk-after-long");
    assert.equal(second.blocks[0].content, "后");
    assert.equal(second.nextCursor, null);
  });

  test("缺父块是 400，父块成环是 409，删除后再次读取就没有这块", async () => {
    const page = await createPage(USER_A);
    const missingParent = await put(USER_A, page.id, [
      block({ id: "blk-orphan", parentBlockId: "blk-nope", content: "孤" }),
    ]);
    assertError(missingParent, 400, "VALIDATION_ERROR", "Parent block is missing");
    assert.deepEqual((await listed(USER_A, page.id)).blocks, []);

    const created = await put(USER_A, page.id, [
      block({ id: "blk-cycle-a", content: "甲" }),
      block({ id: "blk-cycle-b", parentBlockId: "blk-cycle-a", sortKey: "a1", content: "乙" }),
    ]);
    assert.equal(created.status, 200, created.text);
    const cycle = await put(USER_A, page.id, [
      block({ id: "blk-cycle-a", parentBlockId: "blk-cycle-b", content: "甲", baseVersion: 1 }),
      block({ id: "blk-cycle-b", parentBlockId: "blk-cycle-a", sortKey: "a1", content: "乙", baseVersion: 1 }),
    ]);
    assertError(cycle, 409, "CONFLICT", "Block parent cycle");
    const kept = byId((await listed(USER_A, page.id)).blocks);
    assert.equal(kept.get("blk-cycle-a").parentBlockId, null);
    assert.equal(kept.get("blk-cycle-b").parentBlockId, "blk-cycle-a");

    const dropParent = await put(USER_A, page.id, [], [{ id: "blk-cycle-a", baseVersion: 1 }]);
    assertError(dropParent, 400, "VALIDATION_ERROR", "Parent block is missing");
    const stillLinked = byId((await listed(USER_A, page.id)).blocks);
    assert.equal(stillLinked.get("blk-cycle-a").content, "甲");
    assert.equal(stillLinked.get("blk-cycle-b").parentBlockId, "blk-cycle-a");

    const removed = await put(USER_A, page.id, [], [
      { id: "blk-cycle-b", baseVersion: 1 },
      { id: "blk-cycle-a", baseVersion: 1 },
    ]);
    assert.equal(removed.status, 200, removed.text);
    assert.deepEqual(body(removed).blocks, []);
    assert.deepEqual((await listed(USER_A, page.id)).blocks, []);

    const again = await put(USER_A, page.id, [block({ id: "blk-cycle-a", content: "还在" })]);
    assert.equal(again.status, 200, again.text);
    const staleDelete = await put(USER_A, page.id, [], [{ id: "blk-cycle-a", baseVersion: 0 }]);
    assertError(staleDelete, 409, "CONFLICT", "Block version conflict");
    const still = await listed(USER_A, page.id);
    assert.equal(still.blocks.length, 1);
    assert.equal(still.blocks[0].content, "还在");
  });

  test("内容块进垃圾箱，搜索找不到，30 天后定时任务才彻底删", async () => {
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const page = await createPage(USER_A, { title: "块宿主" });
    const created = await put(USER_A, page.id, [block({ id: "blk-trash-old", content: "过期句子" })]);
    assert.equal(created.status, 200, created.text);
    const dropped = await put(USER_A, page.id, [], [{ id: "blk-trash-old", baseVersion: 1 }], { [CLOCK]: String(now - 31 * day) });
    assert.equal(dropped.status, 200, dropped.text);
    assert.deepEqual((await listed(USER_A, page.id)).blocks, []);
    const freshPage = await createPage(USER_A, { title: "新块宿主" });
    await put(USER_A, freshPage.id, [block({ id: "blk-trash-new", content: "还新的句子" })]);
    const freshDrop = await put(USER_A, freshPage.id, [], [{ id: "blk-trash-new", baseVersion: 1 }], { [CLOCK]: String(now - 29 * day) });
    assert.equal(freshDrop.status, 200, freshDrop.text);
    // Listing trash purges with the request clock. now-2d is 29 days after the old delete, still inside 30 days.
    const safe = { [CLOCK]: String(now - 2 * day) };
    const trash = body(await send(USER_A, "/api/trash", { headers: safe }));
    assert.equal(trash.pages.some((item) => item.id === page.id), false);
    assert.equal(trash.blocks.some((item) => item.id === "blk-trash-old" && item.title.includes("过期句子")), true);
    assert.equal(trash.blocks.some((item) => item.id === "blk-trash-new"), true);
    const found = await send(USER_A, `/api/search?q=${encodeURIComponent("过期句子")}`);
    assert.equal(found.status, 200, found.text);
    assert.equal(found.text.includes("过期句子"), false);
    const other = await send(USER_B, "/api/trash", { headers: { [CLOCK]: String(now + 31 * day) } });
    assert.equal(other.status, 200, other.text);
    assert.equal(body(other).blocks.some((item) => item.id === "blk-trash-old"), false);
    assert.equal(body(await send(USER_A, "/api/trash", { headers: safe })).blocks.some((item) => item.id === "blk-trash-old"), true);
    const stolen = await send(USER_B, "/api/trash/blocks/blk-trash-old", { method: "DELETE" });
    assertError(stolen, 404, "NOT_FOUND");
    assert.equal(stolen.text.includes("过期句子"), false);
    const ran = await send(null, `/__scheduled?cron=${encodeURIComponent("0 3 * * *")}`);
    assert.equal(ran.status, 200, ran.text);
    assert.equal(ran.text, "Ran scheduled event");
    const after = body(await send(USER_A, "/api/trash", { headers: safe })).blocks;
    assert.equal(after.some((item) => item.id === "blk-trash-old"), false);
    assert.equal(after.some((item) => item.id === "blk-trash-new"), true);
    const again = await send(USER_A, "/api/trash/blocks/blk-trash-old", { method: "DELETE" });
    assert.equal(again.status, 200, again.text);
  });

  test("父块还在垃圾箱时，不能单独恢复子块", async () => {
    const page = await createPage(USER_A);
    const created = await put(USER_A, page.id, [
      block({ id: "blk-held-parent", content: "父" }),
      block({ id: "blk-held-child", parentBlockId: "blk-held-parent", sortKey: "a1", content: "子" }),
    ]);
    assert.equal(created.status, 200, created.text);
    const dropChild = await put(USER_A, page.id, [], [{ id: "blk-held-child", baseVersion: 1 }]);
    assert.equal(dropChild.status, 200, dropChild.text);
    const dropParent = await put(USER_A, page.id, [], [{ id: "blk-held-parent", baseVersion: 1 }]);
    assert.equal(dropParent.status, 200, dropParent.text);
    assert.deepEqual((await listed(USER_A, page.id)).blocks, []);
    const early = await send(USER_A, "/api/trash/blocks/blk-held-child/restore", { method: "POST" });
    assertError(early, 409, "CONFLICT", "Parent block is in the trash");
    assert.deepEqual((await listed(USER_A, page.id)).blocks, []);
    const held = body(await send(USER_A, "/api/trash"));
    assert.equal(held.blocks.some((item) => item.id === "blk-held-child"), true);
    assert.equal(held.blocks.some((item) => item.id === "blk-held-parent"), true);
    const parentBack = await send(USER_A, "/api/trash/blocks/blk-held-parent/restore", { method: "POST" });
    assert.equal(parentBack.status, 200, parentBack.text);
    const afterParent = byId((await listed(USER_A, page.id)).blocks);
    assert.equal(afterParent.get("blk-held-parent").content, "父");
    assert.equal(afterParent.has("blk-held-child"), false);
    const childBack = await send(USER_A, "/api/trash/blocks/blk-held-child/restore", { method: "POST" });
    assert.equal(childBack.status, 200, childBack.text);
    const afterChild = byId((await listed(USER_A, page.id)).blocks);
    assert.equal(afterChild.get("blk-held-child").content, "子");
    assert.equal(afterChild.get("blk-held-child").parentBlockId, "blk-held-parent");
  });

  test("已删除的页和另一页上的块 id 都是 404", async () => {
    const page = await createPage(USER_A);
    const other = await createPage(USER_A, { title: "另一页" });
    const created = await put(USER_A, page.id, [block({ id: "blk-page", content: "留在原页" })]);
    assert.equal(created.status, 200, created.text);
    const moved = await put(USER_B, other.id, [block({ id: "blk-page", content: "挪走" })]);
    assertError(moved, 404, "NOT_FOUND");
    const sameUser = await put(USER_A, other.id, [block({ id: "blk-page", content: "挪走" })]);
    assertError(sameUser, 404, "NOT_FOUND");
    assert.equal((await listed(USER_A, page.id)).blocks[0].content, "留在原页");
    assert.deepEqual((await listed(USER_A, other.id)).blocks, []);

    const trashed = await send(USER_A, `/api/pages/${page.id}`, { method: "DELETE" });
    assert.equal(trashed.status, 200, trashed.text);
    const read = await send(USER_A, `/api/pages/${page.id}/blocks`);
    assertError(read, 404, "NOT_FOUND");
    const write = await put(USER_A, page.id, [block({ id: "blk-page", content: "删后写", baseVersion: 1 })]);
    assertError(write, 404, "NOT_FOUND");
  });

  test("两个写入同时提交时只有一个成功，页面上是成功的那一版", async () => {
    const page = await createPage(USER_A);
    const created = await put(USER_A, page.id, [block({ id: "blk-race", content: "起点" })]);
    assert.equal(created.status, 200, created.text);
    const [left, right] = await Promise.all([
      put(USER_A, page.id, [block({ id: "blk-race", content: "左", baseVersion: 1 })]),
      put(USER_A, page.id, [block({ id: "blk-race", content: "右", baseVersion: 1 })]),
    ]);
    const results = [left, right];
    const winners = results.filter((item) => item.status === 200);
    const losers = results.filter((item) => item.status === 409);
    assert.equal(winners.length, 1, results.map((item) => `${item.status} ${item.text}`).join("\n"));
    assert.equal(losers.length, 1);
    assertError(losers[0], 409, "CONFLICT");
    const winner = body(winners[0]).blocks[0];
    const found = await listed(USER_A, page.id);
    assert.equal(found.blocks.length, 1);
    assert.equal(found.blocks[0].content, winner.content);
    assert.equal(found.blocks[0].version, winner.version);
  });
});

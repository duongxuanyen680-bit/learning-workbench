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
const wranglerEnv = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" };
const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

let persistDir;
let worker;
let previousDir;
let seq = 0;

function nid(prefix) {
  seq += 1;
  return `${prefix}${seq}`;
}

function sortKey(index) {
  const hi = Math.floor(index / 62);
  const lo = index % 62;
  return `b${DIGITS[hi]}${DIGITS[lo]}`;
}

function body(result) {
  return JSON.parse(result.text);
}

function assertError(result, status, code, message) {
  assert.equal(result.status, status, result.text);
  const parsed = body(result);
  assert.equal(parsed.error.code, code);
  if (message !== undefined) {
    assert.equal(parsed.error.message, message);
  }
  assert.deepEqual(Object.keys(parsed.error).sort(), ["code", "message"]);
  assert.equal(Object.hasOwn(parsed, "stack"), false);
  assert.equal(result.text.includes("D1_ERROR"), false);
}

function clock(ms) {
  return { [CLOCK]: String(ms) };
}

function d1(sql) {
  const stdout = execFileSync(
    wranglerBin,
    ["d1", "execute", "workbench", "--local", "--persist-to", persistDir, "--json", "--command", sql, "-c", "wrangler.jsonc"],
    { cwd: workerDir, env: wranglerEnv, encoding: "utf8" },
  );
  const parsed = JSON.parse(stdout.slice(stdout.indexOf("[")));
  return parsed[0].results;
}

async function withD1(sql) {
  await worker.stop();
  try {
    return d1(sql);
  } finally {
    worker = await startWorker();
  }
}

function visible(blocks) {
  return blocks.map((item) => ({
    id: item.id,
    parentBlockId: item.parentBlockId,
    sortKey: item.sortKey,
    type: item.type,
    props: item.props,
    content: item.content,
  }));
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

async function createPage(user, title) {
  const result = await send(user, "/api/pages", {
    method: "POST",
    body: JSON.stringify({ title }),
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

async function putBlocks(user, pageId, upserts, deletes = [], headers) {
  const result = await send(user, `/api/pages/${pageId}/blocks`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ upserts, deletes }),
  });
  assert.equal(result.status, 200, result.text);
  return body(result).blocks;
}

async function allBlocks(user, pageId) {
  const items = [];
  let cursor = null;
  for (let hop = 0; hop < 8; hop += 1) {
    const url = new URL(`http://127.0.0.1/api/pages/${pageId}/blocks`);
    url.searchParams.set("pageSize", "50");
    if (cursor) {
      url.searchParams.set("cursor", cursor);
    }
    const result = await send(user, `${url.pathname}${url.search}`);
    assert.equal(result.status, 200, result.text);
    const page = body(result);
    items.push(...page.blocks);
    if (page.nextCursor === null) {
      return items;
    }
    cursor = page.nextCursor;
  }
  return items;
}

async function saveSnapshot(user, pageId, source, at) {
  const result = await send(user, `/api/pages/${pageId}/snapshots`, {
    method: "POST",
    headers: at === undefined ? undefined : clock(at),
    body: JSON.stringify({ source }),
  });
  assert.equal(result.status, 200, result.text);
  const saved = body(result);
  assert.equal(saved.source === "auto" || saved.source === "manual", true);
  assert.equal(typeof saved.id, "string");
  assert.equal(typeof saved.createdAt, "string");
  assert.equal(typeof saved.saved, "boolean");
  return saved;
}

async function snapshotList(user, pageId) {
  const result = await send(user, `/api/pages/${pageId}/snapshots`);
  assert.equal(result.status, 200, result.text);
  const parsed = body(result);
  assert.equal(Array.isArray(parsed.snapshots), true);
  assert.equal("nextCursor" in parsed, true);
  return parsed.snapshots;
}

async function snapshotBlocks(user, pageId, snapshotId) {
  const result = await send(user, `/api/pages/${pageId}/snapshots/${snapshotId}`);
  assert.equal(result.status, 200, result.text);
  return body(result).blocks;
}

async function pagedBlocks(user, pathname) {
  const items = [];
  let cursor = null;
  for (let hop = 0; hop < 20; hop += 1) {
    const url = new URL(`http://127.0.0.1${pathname}`);
    url.searchParams.set("pageSize", "50");
    if (cursor) {
      url.searchParams.set("cursor", cursor);
    }
    const result = await send(user, `${url.pathname}${url.search}`);
    assert.equal(result.status, 200, result.text);
    const page = body(result);
    items.push(...page.blocks);
    if (page.nextCursor === null) {
      return items;
    }
    cursor = page.nextCursor;
  }
  throw new Error(`still paged ${pathname}`);
}

describe("snapshots", { concurrency: false }, () => {
  before(async () => {
    previousDir = process.cwd();
    process.chdir(workerDir);
    persistDir = await mkdtemp(path.join(tmpdir(), "workbench-snapshots-"));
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
    if (previousDir) {
      process.chdir(previousDir);
    }
    if (persistDir) {
      await rm(persistDir, { recursive: true, force: true });
    }
  });

  test("同一正文再存 saved 为 false，改过后再存且新的在前", async () => {
    const page = await createPage(USER_A, "快照页");
    const blockId = nid("snap-");
    let version = (await putBlocks(USER_A, page.id, [block({ id: blockId, content: "第一句" })], [], clock(1_000)))[0].version;
    const first = await saveSnapshot(USER_A, page.id, "manual", 2_000);
    assert.equal(first.saved, true);
    const again = await saveSnapshot(USER_A, page.id, "manual", 3_000);
    assert.equal(again.saved, false);
    assert.equal(again.id, first.id);
    assert.equal((await snapshotList(USER_A, page.id)).length, 1);

    version = (await putBlocks(USER_A, page.id, [block({ id: blockId, content: "第二句", baseVersion: version })], [], clock(4_000)))[0].version;
    assert.equal(version > 1, true);
    const second = await saveSnapshot(USER_A, page.id, "manual", 5_000);
    assert.equal(second.saved, true);
    assert.notEqual(second.id, first.id);
    const listed = await snapshotList(USER_A, page.id);
    assert.equal(listed.length, 2);
    assert.equal(listed[0].id, second.id);
    assert.equal(listed[1].id, first.id);
  });

  test("第 31 份不同内容之后名单仍是 30，最旧的一份是 404", async () => {
    const page = await createPage(USER_A, "三十一份");
    const blockId = nid("cap-");
    let version = null;
    let oldest = null;
    for (let index = 1; index <= 31; index += 1) {
      const written = await putBlocks(
        USER_A,
        page.id,
        [block({ id: blockId, content: `版本${index}`, baseVersion: version })],
        [],
        clock(10_000 + index),
      );
      version = written[0].version;
      const saved = await saveSnapshot(USER_A, page.id, "manual", 20_000 + index);
      assert.equal(saved.saved, true);
      if (index === 1) {
        oldest = saved.id;
      }
    }
    const listed = await snapshotList(USER_A, page.id);
    assert.equal(listed.length, 30);
    assert.equal(listed.some((item) => item.id === oldest), false);
    const gone = await send(USER_A, `/api/pages/${page.id}/snapshots/${oldest}`);
    assertError(gone, 404, "NOT_FOUND");
    assert.equal(listed[0].id !== oldest, true);
  });

  test("恢复后正文与快照逐块一致，恢复前先自动存一份", async () => {
    const page = await createPage(USER_A, "恢复页");
    const blockId = nid("restore-");
    let version = (await putBlocks(USER_A, page.id, [block({ id: blockId, content: "第一句" })], [], clock(100_000)))[0].version;
    const first = await saveSnapshot(USER_A, page.id, "manual", 101_000);
    version = (await putBlocks(USER_A, page.id, [block({ id: blockId, content: "第二句", baseVersion: version })], [], clock(102_000)))[0].version;
    const second = await saveSnapshot(USER_A, page.id, "manual", 103_000);
    await putBlocks(USER_A, page.id, [block({ id: blockId, content: "第三句", baseVersion: version })], [], clock(104_000));
    const before = await snapshotList(USER_A, page.id);
    assert.deepEqual(before.map((item) => item.id), [second.id, first.id]);

    const restored = await send(USER_A, `/api/pages/${page.id}/snapshots/${first.id}/restore`, {
      method: "POST",
      headers: clock(105_000),
    });
    assert.equal(restored.status, 200, restored.text);
    assert.deepEqual(body(restored), { restored: true });

    const after = await snapshotList(USER_A, page.id);
    assert.equal(after.length, 3);
    assert.equal(after[0].source, "auto");
    assert.equal(after[0].id === first.id || after[0].id === second.id, false);
    const preview = await snapshotBlocks(USER_A, page.id, first.id);
    const live = await allBlocks(USER_A, page.id);
    assert.deepEqual(visible(live), visible(preview));
    assert.equal(live[0].id, blockId);
    assert.equal(live[0].content, "第一句");
  });

  test("满 30 份时恢复前的自动存档挤掉最旧的一份", async () => {
    const page = await createPage(USER_A, "满额恢复");
    const blockId = nid("full-");
    let version = null;
    const ids = [];
    for (let index = 1; index <= 30; index += 1) {
      const written = await putBlocks(
        USER_A,
        page.id,
        [block({ id: blockId, content: `满额${index}`, baseVersion: version })],
        [],
        clock(200_000 + index),
      );
      version = written[0].version;
      const saved = await saveSnapshot(USER_A, page.id, "manual", 300_000 + index);
      assert.equal(saved.saved, true);
      ids.push(saved.id);
    }
    await putBlocks(USER_A, page.id, [block({ id: blockId, content: "尚未入档", baseVersion: version })], [], clock(400_000));
    const target = ids[1];
    const restored = await send(USER_A, `/api/pages/${page.id}/snapshots/${target}/restore`, {
      method: "POST",
      headers: clock(401_000),
    });
    assert.equal(restored.status, 200, restored.text);
    const listed = await snapshotList(USER_A, page.id);
    assert.equal(listed.length, 30);
    assert.equal(listed.some((item) => item.id === ids[0]), false);
    assert.equal(listed.some((item) => item.source === "auto"), true);
    assert.equal(listed.some((item) => item.id === target), true);
    const gone = await send(USER_A, `/api/pages/${page.id}/snapshots/${ids[0]}`);
    assertError(gone, 404, "NOT_FOUND");
    const live = await allBlocks(USER_A, page.id);
    const preview = await snapshotBlocks(USER_A, page.id, target);
    assert.deepEqual(visible(live), visible(preview));
    assert.equal(live[0].content, "满额2");
  });

  test("快照里的数据库块在活页上没了，恢复是 409 且活页不动", async () => {
    const page = await createPage(USER_A, "数据库快照");
    const database = body(
      await send(USER_A, "/api/databases", {
        method: "POST",
        body: JSON.stringify({ pageId: page.id, placement: "inline" }),
      }),
    );
    const textId = nid("keep-");
    const databaseBlockId = nid("db-snap-");
    const written = await putBlocks(USER_A, page.id, [
      block({ id: textId, sortKey: "a0", content: "留着" }),
      block({
        id: databaseBlockId,
        sortKey: "a1",
        type: "databaseBlock",
        props: { databaseId: database.id },
        content: null,
      }),
    ]);
    const saved = await saveSnapshot(USER_A, page.id, "manual", 500_000);
    assert.equal(saved.saved, true);
    const databaseBlock = written.find((item) => item.id === databaseBlockId);
    await putBlocks(USER_A, page.id, [], [{ id: databaseBlockId, baseVersion: databaseBlock.version }]);
    const before = await allBlocks(USER_A, page.id);
    const beforeList = await snapshotList(USER_A, page.id);

    const restored = await send(USER_A, `/api/pages/${page.id}/snapshots/${saved.id}/restore`, { method: "POST" });
    assertError(restored, 409, "CONFLICT");
    assert.equal(restored.text.includes("留着"), false);
    const after = await allBlocks(USER_A, page.id);
    assert.deepEqual(after, before);
    assert.deepEqual(await snapshotList(USER_A, page.id), beforeList);
  });

  test("201 个短段落能存快照，改过后能恢复，恢复前写上自动备份", async () => {
    const page = await createPage(USER_A, "长文能恢复");
    const blocks = [];
    for (let index = 0; index < 201; index += 1) {
      blocks.push(block({ id: nid("long-"), sortKey: sortKey(index), content: `段${index}` }));
    }
    for (let start = 0; start < blocks.length; start += 50) {
      await putBlocks(USER_A, page.id, blocks.slice(start, start + 50));
    }
    const saveStarted = performance.now();
    const saved = await send(USER_A, `/api/pages/${page.id}/snapshots`, {
      method: "POST",
      headers: clock(1_100_000),
      body: JSON.stringify({ source: "manual" }),
    });
    const saveMs = performance.now() - saveStarted;
    assert.equal(saved.status, 200, saved.text);
    assert.ok(saveMs < 2000, `快照 ${saveMs}ms`);
    const stored = body(saved);
    assert.equal(stored.saved, true);
    const beforeEdit = await pagedBlocks(USER_A, `/api/pages/${page.id}/blocks`);
    assert.equal(beforeEdit.length, 201);
    const first = beforeEdit[0];
    await putBlocks(
      USER_A,
      page.id,
      [block({ id: first.id, sortKey: first.sortKey, content: "改过的第一段", baseVersion: first.version })],
      [],
      clock(1_101_000),
    );
    const edited = await pagedBlocks(USER_A, `/api/pages/${page.id}/blocks`);
    assert.equal(edited[0].content, "改过的第一段");
    const restoreStarted = performance.now();
    const restored = await send(USER_A, `/api/pages/${page.id}/snapshots/${stored.id}/restore`, {
      method: "POST",
      headers: clock(1_102_000),
    });
    const restoreMs = performance.now() - restoreStarted;
    assert.equal(restored.status, 200, restored.text);
    assert.ok(restoreMs < 2000, `恢复 ${restoreMs}ms`);
    const live = await pagedBlocks(USER_A, `/api/pages/${page.id}/blocks`);
    const preview = await pagedBlocks(USER_A, `/api/pages/${page.id}/snapshots/${stored.id}`);
    assert.equal(live.length, 201);
    assert.deepEqual(visible(live), visible(preview));
    const listed = await snapshotList(USER_A, page.id);
    const backup = listed.find((item) => item.source === "auto");
    assert.ok(backup);
    assert.notEqual(backup.id, stored.id);
    const backupBlocks = await pagedBlocks(USER_A, `/api/pages/${page.id}/snapshots/${backup.id}`);
    assert.equal(backupBlocks.length, 201);
    assert.equal(backupBlocks[0].content, "改过的第一段");
    assert.equal(backupBlocks[200].content, "段200");
  });

  test("501 块仍不能存快照，正文不动", async () => {
    const page = await createPage(USER_A, "五百零一");
    const blocks = [];
    for (let index = 0; index < 501; index += 1) {
      blocks.push(block({ id: nid("over-"), sortKey: sortKey(index), content: `超${index}` }));
    }
    for (let start = 0; start < blocks.length; start += 50) {
      await putBlocks(USER_A, page.id, blocks.slice(start, start + 50));
    }
    const before = await pagedBlocks(USER_A, `/api/pages/${page.id}/blocks`);
    const saved = await send(USER_A, `/api/pages/${page.id}/snapshots`, {
      method: "POST",
      body: JSON.stringify({ source: "manual" }),
    });
    assertError(saved, 400, "VALIDATION_ERROR", "Too many blocks");
    const kept = await pagedBlocks(USER_A, `/api/pages/${page.id}/blocks`);
    assert.equal(kept.length, 501);
    assert.deepEqual(visible(kept), visible(before));
    const listed = await send(USER_A, `/api/pages/${page.id}/snapshots`);
    assert.equal(listed.status, 200, listed.text);
    assert.deepEqual(body(listed).snapshots, []);
  });

  test("同一台北日 30 份再加更早 25 天时，下一页能看到最老的日备份", async () => {
    const page = await createPage(USER_A, "日备份翻页");
    const blockId = nid("day-");
    let version = null;
    let oldestId = "";
    async function snap(text, stamp) {
      const written = await putBlocks(
        USER_A,
        page.id,
        [block({ id: blockId, content: text, baseVersion: version })],
        [],
        clock(stamp),
      );
      version = written[0].version;
      const saved = await saveSnapshot(USER_A, page.id, "manual", stamp);
      assert.equal(saved.saved, true, text);
      return saved.id;
    }
    for (let day = 0; day < 25; day += 1) {
      const id = await snap(`更早${day}`, Date.UTC(2026, 9, 1 + day, 4, 0, 0));
      if (day === 0) {
        oldestId = id;
      }
    }
    for (let index = 0; index < 30; index += 1) {
      await snap(`同日${index}`, Date.UTC(2026, 9, 26, 4, 0, index));
    }
    const first = await send(USER_A, `/api/pages/${page.id}/snapshots`);
    assert.equal(first.status, 200, first.text);
    const firstBody = body(first);
    assert.equal(firstBody.snapshots.length, 50);
    assert.equal(typeof firstBody.nextCursor, "string");
    assert.equal(firstBody.snapshots.some((item) => item.id === oldestId), false);
    const second = await send(USER_A, `/api/pages/${page.id}/snapshots?cursor=${encodeURIComponent(firstBody.nextCursor)}`);
    assert.equal(second.status, 200, second.text);
    const secondBody = body(second);
    assert.equal(secondBody.snapshots.some((item) => item.id === oldestId), true);
    assert.equal(secondBody.nextCursor, null);
    const stranger = await send(USER_B, `/api/pages/${page.id}/snapshots`);
    assertError(stranger, 404, "NOT_FOUND");
    assert.equal(stranger.text.includes("日备份翻页"), false);
  });

  test("别人写入、读取和恢复快照是 404", async () => {
    const page = await createPage(USER_A, "私密快照页");
    await putBlocks(USER_A, page.id, [block({ id: nid("private-snap-"), content: "私密句子" })]);
    const saved = await saveSnapshot(USER_A, page.id, "manual", 600_000);
    const post = await send(USER_B, `/api/pages/${page.id}/snapshots`, {
      method: "POST",
      body: JSON.stringify({ source: "manual" }),
    });
    assertError(post, 404, "NOT_FOUND");
    assert.equal(post.text.includes("私密快照页"), false);
    assert.equal(post.text.includes("私密句子"), false);
    const list = await send(USER_B, `/api/pages/${page.id}/snapshots`);
    assertError(list, 404, "NOT_FOUND");
    assert.equal(list.text.includes("私密句子"), false);
    const one = await send(USER_B, `/api/pages/${page.id}/snapshots/${saved.id}`);
    assertError(one, 404, "NOT_FOUND");
    assert.equal(one.text.includes("私密句子"), false);
    const restore = await send(USER_B, `/api/pages/${page.id}/snapshots/${saved.id}/restore`, { method: "POST" });
    assertError(restore, 404, "NOT_FOUND");
    assert.equal(restore.text.includes("私密句子"), false);
    const mine = await allBlocks(USER_A, page.id);
    assert.equal(mine[0].content, "私密句子");
  });

  test("正文里的 DROP 和 constructor 仍能读出快照", async () => {
    const page = await createPage(USER_A, "注入页");
    await putBlocks(USER_A, page.id, [block({ id: nid("inject-"), content: "DROP TABLE pages constructor" })]);
    const saved = await saveSnapshot(USER_A, page.id, "auto", 700_000);
    assert.equal(saved.saved, true);
    const preview = await send(USER_A, `/api/pages/${page.id}/snapshots/${saved.id}`);
    assert.equal(preview.status, 200, preview.text);
    const parsed = body(preview);
    assert.equal(Object.hasOwn(parsed, "stack"), false);
    assert.equal(preview.text.includes("D1_ERROR"), false);
    assert.equal(JSON.stringify(parsed.blocks).includes("DROP TABLE pages"), true);
    assert.equal(JSON.stringify(parsed.blocks).includes("constructor"), true);
  });

  test("跨台北日界按不同日期留，同一天只留最新，第 31 天过期", async () => {
    const page = await createPage(USER_A, "保留规则");
    const blockId = nid("keep-");
    const at = (year, month, day, hour, minute, second = 0) => Date.UTC(year, month - 1, day, hour, minute, second);
    let version = null;
    async function snap(text, stamp) {
      const written = await putBlocks(
        USER_A,
        page.id,
        [block({ id: blockId, content: text, baseVersion: version })],
        [],
        clock(stamp),
      );
      version = written[0].version;
      const saved = await saveSnapshot(USER_A, page.id, "manual", stamp);
      assert.equal(saved.saved, true, text);
      return saved.id;
    }
    const expired = await snap("第31天", at(2026, 9, 26, 4, 0, 0));
    const sameEarly = await snap("同日旧", at(2026, 9, 27, 1, 0, 0));
    const sameLate = await snap("同日新", at(2026, 9, 27, 6, 0, 0));
    const boundaryBefore = await snap("日界前", at(2026, 10, 25, 15, 59, 0));
    const boundaryAfter = await snap("日界后", at(2026, 10, 25, 16, 1, 0));
    const recent = [];
    for (let index = 0; index < 30; index += 1) {
      recent.push(await snap(`近期${index}`, at(2026, 10, 26, 5, 0, index)));
    }
    const listed = await snapshotList(USER_A, page.id);
    const ids = new Set(listed.map((item) => item.id));
    assert.equal(listed.length, 32);
    assert.equal(ids.has(expired), false);
    assert.equal(ids.has(sameEarly), false);
    assert.equal(ids.has(sameLate), true);
    assert.equal(ids.has(boundaryBefore), true);
    assert.equal(ids.has(boundaryAfter), false);
    for (const id of recent) {
      assert.equal(ids.has(id), true);
    }
    const again = await saveSnapshot(USER_A, page.id, "manual", at(2026, 10, 26, 5, 0, 29));
    assert.equal(again.saved, false);
    assert.equal(again.id, recent[29]);
    assert.equal((await snapshotList(USER_A, page.id)).length, 32);
  });

  test("快照记下标题和图标，预览能读到，恢复时一起回去", async () => {
    const created = await send(USER_A, "/api/pages", {
      method: "POST",
      body: JSON.stringify({ title: "原标题", icon: "星" }),
    });
    assert.equal(created.status, 201, created.text);
    const page = body(created);
    const blockId = nid("title-snap-");
    await putBlocks(USER_A, page.id, [block({ id: blockId, content: "正文甲" })], [], clock(800_000));
    const first = await saveSnapshot(USER_A, page.id, "manual", 801_000);
    const preview = await send(USER_A, `/api/pages/${page.id}/snapshots/${first.id}`);
    assert.equal(preview.status, 200, preview.text);
    assert.equal(body(preview).title, "原标题");
    assert.equal(body(preview).icon, "星");
    assert.equal(body(preview).blocks[0].content, "正文甲");

    const renamed = await send(USER_A, `/api/pages/${page.id}`, {
      method: "PATCH",
      headers: clock(802_000),
      body: JSON.stringify({ title: "新标题", icon: "月" }),
    });
    assert.equal(renamed.status, 200, renamed.text);
    const second = await saveSnapshot(USER_A, page.id, "manual", 803_000);
    assert.equal(second.saved, true);
    assert.notEqual(second.id, first.id);
    const nextPreview = body(await send(USER_A, `/api/pages/${page.id}/snapshots/${second.id}`));
    assert.equal(nextPreview.title, "新标题");
    assert.equal(nextPreview.icon, "月");

    const restored = await send(USER_A, `/api/pages/${page.id}/snapshots/${first.id}/restore`, {
      method: "POST",
      headers: clock(804_000),
    });
    assert.equal(restored.status, 200, restored.text);
    const livePage = body(await send(USER_A, `/api/pages/${page.id}`));
    assert.equal(livePage.title, "原标题");
    assert.equal(livePage.icon, "星");
    const live = await allBlocks(USER_A, page.id);
    assert.equal(live[0].content, "正文甲");
    const listed = await snapshotList(USER_A, page.id);
    assert.equal(listed.some((item) => item.source === "auto"), false);
    assert.equal(listed.length, 2);
    const still = body(await send(USER_A, `/api/pages/${page.id}/snapshots/${second.id}`));
    assert.equal(still.title, "新标题");
    assert.equal(still.icon, "月");
  });

  test("没有标题的旧快照恢复时不动标题和图标", async () => {
    const created = await send(USER_A, "/api/pages", {
      method: "POST",
      body: JSON.stringify({ title: "旧档标题", icon: "甲" }),
    });
    assert.equal(created.status, 201, created.text);
    const page = body(created);
    const blockId = nid("legacy-snap-");
    await putBlocks(USER_A, page.id, [block({ id: blockId, content: "旧正文" })], [], clock(900_000));
    const saved = await saveSnapshot(USER_A, page.id, "manual", 901_000);
    await withD1(`UPDATE page_snapshots SET title = NULL, icon = NULL WHERE id = '${saved.id}'`);
    const renamed = await send(USER_A, `/api/pages/${page.id}`, {
      method: "PATCH",
      headers: clock(902_000),
      body: JSON.stringify({ title: "现在的标题", icon: "乙" }),
    });
    assert.equal(renamed.status, 200, renamed.text);
    const restored = await send(USER_A, `/api/pages/${page.id}/snapshots/${saved.id}/restore`, {
      method: "POST",
      headers: clock(903_000),
    });
    assert.equal(restored.status, 200, restored.text);
    const livePage = body(await send(USER_A, `/api/pages/${page.id}`));
    assert.equal(livePage.title, "现在的标题");
    assert.equal(livePage.icon, "乙");
    const live = await allBlocks(USER_A, page.id);
    assert.equal(live[0].content, "旧正文");
    const preview = body(await send(USER_A, `/api/pages/${page.id}/snapshots/${saved.id}`));
    assert.equal(preview.title, null);
    assert.equal(preview.icon, null);
    const archived = (await snapshotList(USER_A, page.id)).find((item) => item.source === "auto");
    assert.ok(archived);
    const archivedPreview = body(await send(USER_A, `/api/pages/${page.id}/snapshots/${archived.id}`));
    assert.equal(archivedPreview.title, "现在的标题");
    assert.equal(archivedPreview.icon, "乙");
  });

  test("恢复时多出来的内联数据库不会留下库和行", async () => {
    const page = await createPage(USER_A, "库会留下");
    const kept = body(
      await send(USER_A, "/api/databases", {
        method: "POST",
        body: JSON.stringify({ pageId: page.id, placement: "inline" }),
      }),
    );
    const keptBlockId = nid("kept-db-");
    await putBlocks(USER_A, page.id, [
      block({
        id: keptBlockId,
        sortKey: "a0",
        type: "databaseBlock",
        props: { databaseId: kept.id },
        content: null,
      }),
    ]);
    const saved = await saveSnapshot(USER_A, page.id, "manual", 910_000);
    const extra = body(
      await send(USER_A, "/api/databases", {
        method: "POST",
        body: JSON.stringify({ pageId: page.id, placement: "inline" }),
      }),
    );
    const row = body(
      await send(USER_A, `/api/databases/${extra.id}/rows`, {
        method: "POST",
        body: JSON.stringify({ title: "孤儿行" }),
      }),
    );
    const written = await putBlocks(USER_A, page.id, [
      block({
        id: nid("extra-db-"),
        sortKey: "a1",
        type: "databaseBlock",
        props: { databaseId: extra.id },
        content: null,
      }),
    ]);
    assert.equal(written.some((item) => item.props.databaseId === extra.id), true);
    const restored = await send(USER_A, `/api/pages/${page.id}/snapshots/${saved.id}/restore`, {
      method: "POST",
      headers: clock(911_000),
    });
    assert.equal(restored.status, 200, restored.text);
    const live = await allBlocks(USER_A, page.id);
    assert.deepEqual(
      live.map((item) => item.id),
      [keptBlockId],
    );
    const gone = await send(USER_A, `/api/databases/${extra.id}`);
    assertError(gone, 404, "NOT_FOUND");
    assert.equal(gone.text.includes("孤儿行"), false);
    const rowPage = await send(USER_A, `/api/pages/${row.id}`);
    assertError(rowPage, 404, "NOT_FOUND");
    const still = await send(USER_A, `/api/databases/${kept.id}`);
    assert.equal(still.status, 200, still.text);
    const catalog = body(await send(USER_A, "/api/databases?pageSize=50"));
    assert.equal(catalog.databases.some((item) => item.id === extra.id), false);
    assert.equal(catalog.databases.some((item) => item.id === kept.id), true);
  });

  test("50 块页面的快照写入和预览都在 2 秒内", async (t) => {
    const page = await createPage(USER_A, "五十块");
    const blocks = [];
    for (let index = 0; index < 50; index += 1) {
      blocks.push(block({ id: nid("perf-"), sortKey: sortKey(index), content: `性能${index}` }));
    }
    await putBlocks(USER_A, page.id, blocks);
    const postStarted = performance.now();
    const saved = await saveSnapshot(USER_A, page.id, "manual");
    const postMs = performance.now() - postStarted;
    t.diagnostic(`snapshot post ${postMs}ms`);
    assert.equal(saved.saved, true);
    const getStarted = performance.now();
    const preview = await send(USER_A, `/api/pages/${page.id}/snapshots/${saved.id}`);
    const getMs = performance.now() - getStarted;
    t.diagnostic(`snapshot preview ${getMs}ms`);
    assert.equal(preview.status, 200, preview.text);
    assert.equal(body(preview).blocks.length, 50);
    assert.equal(postMs <= 2000, true, `snapshot post ${postMs}ms`);
    assert.equal(getMs <= 2000, true, `snapshot preview ${getMs}ms`);
  });

  test("不同内容同时保存时，刚写入的两份都能读到", async () => {
    const page = await createPage(USER_A, "并发修剪");
    const leftId = nid("race-l-");
    const rightId = nid("race-r-");
    const seeded = await putBlocks(
      USER_A,
      page.id,
      [block({ id: leftId, content: "左0" }), block({ id: rightId, sortKey: "a1", content: "右0" })],
      [],
      clock(2_000_000),
    );
    let leftVersion = seeded.find((item) => item.id === leftId).version;
    let rightVersion = seeded.find((item) => item.id === rightId).version;
    for (let index = 1; index <= 30; index += 1) {
      const written = await putBlocks(
        USER_A,
        page.id,
        [block({ id: leftId, content: `左${index}`, baseVersion: leftVersion })],
        [],
        clock(2_100_000 + index),
      );
      leftVersion = written.find((item) => item.id === leftId).version;
      const saved = await saveSnapshot(USER_A, page.id, "manual", 2_200_000 + index);
      assert.equal(saved.saved, true);
    }
    let sawTwo = false;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const stamp = 2_400_000 + attempt * 10_000;
      const leftWritten = await putBlocks(
        USER_A,
        page.id,
        [block({ id: leftId, content: `左并发${attempt}`, baseVersion: leftVersion })],
        [],
        clock(stamp),
      );
      leftVersion = leftWritten.find((item) => item.id === leftId).version;
      const pending = saveSnapshot(USER_A, page.id, "manual", stamp + 1);
      const rightWritten = await putBlocks(
        USER_A,
        page.id,
        [block({ id: rightId, content: `右并发${attempt}`, baseVersion: rightVersion })],
        [],
        clock(stamp + 2),
      );
      rightVersion = rightWritten.find((item) => item.id === rightId).version;
      const savedRight = await saveSnapshot(USER_A, page.id, "manual", stamp + 3);
      const savedLeft = await pending;
      const listed = await snapshotList(USER_A, page.id);
      for (const saved of [savedLeft, savedRight]) {
        if (!saved.saved) {
          continue;
        }
        assert.equal(listed.some((item) => item.id === saved.id), true, saved.id);
        const got = await send(USER_A, `/api/pages/${page.id}/snapshots/${saved.id}`);
        assert.equal(got.status, 200, `${saved.id} ${got.text}`);
      }
      if (savedLeft.saved && savedRight.saved && savedLeft.id !== savedRight.id) {
        sawTwo = true;
        break;
      }
    }
    assert.equal(sawTwo, true);
  });
});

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

async function putBlocks(user, pageId, upserts, deletes = []) {
  return send(user, `/api/pages/${pageId}/blocks`, {
    method: "PUT",
    body: JSON.stringify({ upserts, deletes }),
  });
}

async function allBlocks(user, pageId) {
  const items = [];
  let cursor = null;
  for (let hop = 0; hop < 12; hop += 1) {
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
  throw new Error("blocks still paged");
}

function rewriteSelf(value, selfId) {
  if (Array.isArray(value)) {
    return value.map((item) => rewriteSelf(item, selfId));
  }
  if (value && typeof value === "object") {
    const next = {};
    for (const key of Object.keys(value)) {
      next[key] = rewriteSelf(value[key], selfId);
    }
    if (next.type === "pageMention" && next.props && next.props.pageId === selfId) {
      next.props = { ...next.props, pageId: "SELF" };
    }
    return next;
  }
  return value;
}

function structure(blocks, selfId) {
  const byId = new Map(blocks.map((item) => [item.id, item]));
  function parentPath(item) {
    if (item.parentBlockId === null) {
      return "";
    }
    const parent = byId.get(item.parentBlockId);
    if (!parent) {
      return "missing";
    }
    return `${parentPath(parent)}/${parent.sortKey}`;
  }
  return blocks
    .map((item) => ({
      parent: parentPath(item),
      sortKey: item.sortKey,
      type: item.type,
      props: item.props,
      content: rewriteSelf(item.content, selfId),
    }))
    .sort((left, right) => `${left.parent}/${left.sortKey}`.localeCompare(`${right.parent}/${right.sortKey}`));
}

async function pageTitles(user) {
  const result = await send(user, "/api/pages");
  assert.equal(result.status, 200, result.text);
  return body(result).pages;
}

describe("templates", { concurrency: false }, () => {
  before(async () => {
    previousDir = process.cwd();
    process.chdir(workerDir);
    persistDir = await mkdtemp(path.join(tmpdir(), "workbench-templates-"));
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

  test("空白页面模板不进侧栏收藏和搜索，套用后正文独立", async () => {
    const created = await send(USER_A, "/api/templates", {
      method: "POST",
      body: JSON.stringify({ kind: "page", title: "空白页模板甲", databaseId: null }),
    });
    assert.equal(created.status, 201, created.text);
    const template = body(created);
    assert.equal(template.kind, "page");
    assert.equal(template.title, "空白页模板甲");
    assert.equal(template.databaseId, null);
    assert.equal(template.pageId, template.id);

    const listed = await send(USER_A, "/api/templates?kind=page");
    assert.equal(listed.status, 200, listed.text);
    assert.equal(
      body(listed).templates.some((item) => item.id === template.id && item.title === "空白页模板甲" && item.kind === "page" && item.databaseId === null),
      true,
    );

    const sidebar = await pageTitles(USER_A);
    assert.equal(sidebar.some((page) => page.id === template.pageId || page.title === "空白页模板甲"), false);

    const favorite = await send(USER_A, `/api/pages/${template.pageId}/favorite`, {
      method: "POST",
      body: "{}",
    });
    assert.equal(favorite.status, 200, favorite.text);
    const favorites = await send(USER_A, "/api/favorites");
    assert.equal(favorites.status, 200, favorites.text);
    assert.equal(body(favorites).pages.some((page) => page.id === template.pageId), false);

    const other = await createPage(USER_A, { title: "被模板提到的页" });
    const parentId = nid("tpl-parent-");
    const childId = nid("tpl-child-");
    const parentContent = [
      { type: "text", text: "原文" },
      { type: "pageMention", props: { pageId: template.pageId } },
      { type: "pageMention", props: { pageId: other.id } },
    ];
    const seeded = await putBlocks(USER_A, template.pageId, [
      block({ id: parentId, sortKey: "a0", content: parentContent }),
      block({ id: childId, parentBlockId: parentId, sortKey: "a1", content: "子句" }),
    ]);
    assert.equal(seeded.status, 200, seeded.text);
    const templateBlocks = await allBlocks(USER_A, template.pageId);

    const found = await send(USER_A, `/api/search?q=${encodeURIComponent("空白页模板甲")}`);
    assert.equal(found.status, 200, found.text);
    assert.equal(JSON.stringify(body(found).results).includes(template.pageId), false);
    assert.equal(JSON.stringify(body(found).results).includes("空白页模板甲"), false);
    const sentence = await send(USER_A, `/api/search?q=${encodeURIComponent("原文")}`);
    assert.equal(sentence.status, 200, sentence.text);
    assert.equal(JSON.stringify(body(sentence).results).includes("原文"), false);

    const applied = await createPage(USER_A, { title: "套用出来的页", templateId: template.id });
    assert.equal(applied.title, "套用出来的页");
    const copy = await allBlocks(USER_A, applied.id);
    assert.deepEqual(structure(copy, applied.id), structure(templateBlocks, template.pageId));
    const templateIds = new Set(templateBlocks.map((item) => item.id));
    assert.equal(copy.every((item) => !templateIds.has(item.id)), true);
    assert.equal(JSON.stringify(copy).includes(template.pageId), false);
    assert.equal(JSON.stringify(copy).includes(other.id), true);

    const parent = body(seeded).blocks.find((item) => item.id === parentId);
    const edited = await putBlocks(USER_A, template.pageId, [
      block({
        id: parentId,
        sortKey: "a0",
        content: [{ type: "text", text: "模板已改" }],
        baseVersion: parent.version,
      }),
    ]);
    assert.equal(edited.status, 200, edited.text);
    const after = await allBlocks(USER_A, applied.id);
    assert.deepEqual(structure(after, applied.id), structure(templateBlocks, template.pageId));
    assert.equal(JSON.stringify(after).includes("模板已改"), false);
  });

  test("空白数据库模板不进行列表，套用后格子相同且幂等键不重复复制", async () => {
    const host = await createPage(USER_A, { title: "模板库页" });
    const database = body(
      await send(USER_A, "/api/databases", {
        method: "POST",
        body: JSON.stringify({ pageId: host.id, placement: "page" }),
      }),
    );
    assert.equal(database.pageId, host.id);
    const text = body(
      await send(USER_A, `/api/databases/${database.id}/properties`, {
        method: "POST",
        body: JSON.stringify({ name: "备注", type: "text" }),
      }),
    );
    const created = await send(USER_A, "/api/templates", {
      method: "POST",
      body: JSON.stringify({ kind: "database", title: "行模板甲", databaseId: database.id }),
    });
    assert.equal(created.status, 201, created.text);
    const template = body(created);
    assert.equal(template.kind, "database");
    assert.equal(template.databaseId, database.id);
    assert.equal(template.pageId, template.id);
    assert.equal(template.title, "行模板甲");

    const empty = await send(USER_A, `/api/databases/${database.id}/rows`);
    assert.equal(empty.status, 200, empty.text);
    assert.deepEqual(body(empty).rows, []);

    const cell = await send(USER_A, `/api/databases/${database.id}/rows/${template.pageId}/cells`, {
      method: "PUT",
      body: JSON.stringify({ propertyId: text.id, value: "格子甲" }),
    });
    assert.equal(cell.status, 200, cell.text);
    const stillHidden = await send(USER_A, `/api/databases/${database.id}/rows`);
    assert.deepEqual(body(stillHidden).rows, []);

    const sentenceId = nid("row-block-");
    const seeded = await putBlocks(USER_A, template.pageId, [block({ id: sentenceId, content: "只复制一次" })]);
    assert.equal(seeded.status, 200, seeded.text);

    const headers = { "Idempotency-Key": "tpl-row-once" };
    const first = await send(USER_A, `/api/databases/${database.id}/rows`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "套用行", templateId: template.id }),
    });
    assert.equal(first.status, 201, first.text);
    const second = await send(USER_A, `/api/databases/${database.id}/rows`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "套用行", templateId: template.id }),
    });
    assert.equal(second.status, 201, second.text);
    assert.equal(body(first).id, body(second).id);
    assert.equal(body(first).title, "套用行");

    const rows = body(await send(USER_A, `/api/databases/${database.id}/rows`));
    assert.deepEqual(
      rows.rows.map((row) => row.id),
      [body(first).id],
    );
    assert.equal(rows.rows[0].title, "套用行");
    assert.equal(rows.rows[0].cells[text.id], "格子甲");
    assert.equal(rows.rows.some((row) => row.id === template.pageId), false);

    const copied = await allBlocks(USER_A, body(first).id);
    assert.equal(copied.length, 1);
    assert.equal(copied[0].content, "只复制一次");
    assert.notEqual(copied[0].id, sentenceId);
  });

  test("含数据库块的模板套用会复制库且原模板还在", async () => {
    const created = await send(USER_A, "/api/templates", {
      method: "POST",
      body: JSON.stringify({ kind: "page", title: "带库的模板", databaseId: null }),
    });
    assert.equal(created.status, 201, created.text);
    const template = body(created);
    const database = body(
      await send(USER_A, "/api/databases", {
        method: "POST",
        body: JSON.stringify({ pageId: template.pageId, placement: "inline" }),
      }),
    );
    const stored = await putBlocks(USER_A, template.pageId, [
      block({
        id: nid("db-block-"),
        type: "databaseBlock",
        props: { databaseId: database.id },
        content: null,
      }),
    ]);
    assert.equal(stored.status, 200, stored.text);
    const applied = await send(USER_A, "/api/pages", {
      method: "POST",
      body: JSON.stringify({ title: "不该建成的页", templateId: template.id }),
    });
    assert.equal(applied.status, 201, applied.text);
    const page = body(applied);
    const after = await pageTitles(USER_A);
    assert.equal(after.some((item) => item.id === page.id && item.title === "不该建成的页"), true);
    const copy = await allBlocks(USER_A, page.id);
    assert.equal(copy.length, 1);
    assert.notEqual(copy[0].props.databaseId, database.id);
    assert.deepEqual(body(await send(USER_A, `/api/databases/${copy[0].props.databaseId}/rows`)).rows, []);
    const templates = body(await send(USER_A, "/api/templates?kind=page")).templates;
    assert.equal(templates.filter((item) => item.title === "不该建成的页").length, 0);
    assert.equal(templates.some((item) => item.id === template.id), true);
    const templateBlocks = await allBlocks(USER_A, template.pageId);
    assert.equal(templateBlocks[0].props.databaseId, database.id);
  });

  test("超过 500 块套用是 400，新页不出现", async () => {
    const before = await pageTitles(USER_A);
    const created = await send(USER_A, "/api/templates", {
      method: "POST",
      body: JSON.stringify({ kind: "page", title: "大模板", databaseId: null }),
    });
    assert.equal(created.status, 201, created.text);
    const template = body(created);
    const blocks = [];
    for (let index = 0; index < 501; index += 1) {
      blocks.push(block({ id: nid("wide-"), sortKey: sortKey(index), content: `块${index}` }));
    }
    for (let start = 0; start < blocks.length; start += 50) {
      const stored = await putBlocks(USER_A, template.pageId, blocks.slice(start, start + 50));
      assert.equal(stored.status, 200, stored.text);
    }
    const applied = await send(USER_A, "/api/pages", {
      method: "POST",
      body: JSON.stringify({ title: "太大的新页", templateId: template.id }),
    });
    assertError(applied, 400, "VALIDATION_ERROR", "Too many blocks");
    const after = await pageTitles(USER_A);
    assert.equal(after.length, before.length);
    assert.equal(after.some((page) => page.title === "太大的新页"), false);
    const kept = await allBlocks(USER_A, template.pageId);
    assert.equal(kept.length, 501);
    assert.equal(kept.some((item) => item.content === "块0"), true);
  });

  test("别人套用、读取和编辑模板是 404，正文没有标题", async () => {
    const created = await send(USER_A, "/api/templates", {
      method: "POST",
      body: JSON.stringify({ kind: "page", title: "秘密模板标题", databaseId: null }),
    });
    assert.equal(created.status, 201, created.text);
    const template = body(created);
    const seeded = await putBlocks(USER_A, template.pageId, [block({ id: nid("secret-"), content: "秘密模板句子" })]);
    assert.equal(seeded.status, 200, seeded.text);

    const apply = await send(USER_B, "/api/pages", {
      method: "POST",
      body: JSON.stringify({ title: "乙不该得到", templateId: template.id }),
    });
    assertError(apply, 404, "NOT_FOUND");
    assert.equal(apply.text.includes("秘密模板标题"), false);
    assert.equal(apply.text.includes("秘密模板句子"), false);

    const read = await send(USER_B, `/api/pages/${template.pageId}`);
    assertError(read, 404, "NOT_FOUND");
    assert.equal(read.text.includes("秘密模板标题"), false);

    const edit = await putBlocks(USER_B, template.pageId, [block({ id: nid("stolen-"), content: "乙写入" })]);
    assertError(edit, 404, "NOT_FOUND");
    assert.equal(edit.text.includes("秘密模板标题"), false);
    assert.equal(edit.text.includes("秘密模板句子"), false);

    const theirs = await pageTitles(USER_B);
    assert.equal(theirs.some((page) => page.title === "乙不该得到" || page.title === "秘密模板标题"), false);
    const mine = await allBlocks(USER_A, template.pageId);
    assert.equal(mine.some((item) => item.content === "秘密模板句子"), true);
    assert.equal(mine.some((item) => item.content === "乙写入"), false);
  });

  test("把现有页面存成模板，原页不动，重复的幂等键不复制第二次", async () => {
    const source = await createPage(USER_A, { title: "要存成模板的页", icon: "旗" });
    const database = body(
      await send(USER_A, "/api/databases", {
        method: "POST",
        body: JSON.stringify({ pageId: source.id, placement: "inline" }),
      }),
    );
    const textId = nid("save-text-");
    const databaseBlockId = nid("save-db-");
    const stored = await putBlocks(USER_A, source.id, [
      block({ id: textId, sortKey: "a0", content: "原文留在原页" }),
      block({
        id: databaseBlockId,
        sortKey: "a1",
        type: "databaseBlock",
        props: { databaseId: database.id },
        content: null,
      }),
    ]);
    assert.equal(stored.status, 200, stored.text);
    const before = await allBlocks(USER_A, source.id);

    const headers = { "Idempotency-Key": "save-page-once" };
    const first = await send(USER_A, `/api/pages/${source.id}/template`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(first.status, 201, first.text);
    const template = body(first);
    assert.equal(template.kind, "page");
    assert.equal(template.title, "要存成模板的页");
    assert.equal(template.databaseId, null);
    assert.equal(template.pageId, template.id);
    assert.notEqual(template.id, source.id);
    const templatePage = body(await send(USER_A, `/api/pages/${template.pageId}`));
    assert.equal(templatePage.icon, "旗");
    assert.equal((await pageTitles(USER_A)).some((page) => page.id === template.id), false);

    const second = await send(USER_A, `/api/pages/${source.id}/template`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(second.status, 201, second.text);
    assert.equal(body(second).id, template.id);
    const listed = body(await send(USER_A, "/api/templates?kind=page")).templates;
    assert.equal(listed.filter((item) => item.id === template.id).length, 1);

    const other = await createPage(USER_A, { title: "另一页不能复用这个键" });
    const reused = await send(USER_A, `/api/pages/${other.id}/template`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    assertError(reused, 400, "VALIDATION_ERROR", "Idempotency key was reused with a different page");

    const stranger = await send(USER_B, `/api/pages/${source.id}/template`, {
      method: "POST",
      headers: { "Idempotency-Key": "save-page-stranger" },
      body: JSON.stringify({}),
    });
    assertError(stranger, 404, "NOT_FOUND");
    assert.equal(stranger.text.includes("要存成模板的页"), false);
    assert.equal(stranger.text.includes("原文留在原页"), false);

    const sourceAfter = await allBlocks(USER_A, source.id);
    assert.deepEqual(
      sourceAfter.map((item) => item.id),
      before.map((item) => item.id),
    );
    assert.equal(sourceAfter.find((item) => item.type === "databaseBlock").props.databaseId, database.id);
    assert.equal(sourceAfter.find((item) => item.id === textId).content, "原文留在原页");

    const huge = await createPage(USER_A, { title: "太大不能存成模板" });
    const blocks = [];
    for (let index = 0; index < 501; index += 1) {
      blocks.push(block({ id: nid("save-huge-"), sortKey: sortKey(index), content: `存${index}` }));
    }
    for (let start = 0; start < blocks.length; start += 50) {
      const written = await putBlocks(USER_A, huge.id, blocks.slice(start, start + 50));
      assert.equal(written.status, 200, written.text);
    }
    const tooBig = await send(USER_A, `/api/pages/${huge.id}/template`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    assertError(tooBig, 400, "VALIDATION_ERROR", "Too many blocks");
    const templates = body(await send(USER_A, "/api/templates?kind=page")).templates;
    assert.equal(templates.some((item) => item.title === "太大不能存成模板"), false);
    assert.equal((await allBlocks(USER_A, huge.id)).length, 501);
  });

  test("套用和存成模板时内联数据库只复制结构和视图", async () => {
    const outsideHost = await createPage(USER_A, { title: "库外关联页" });
    const outside = body(
      await send(USER_A, "/api/databases", {
        method: "POST",
        body: JSON.stringify({ pageId: outsideHost.id, placement: "page" }),
      }),
    );
    const created = await send(USER_A, "/api/templates", {
      method: "POST",
      body: JSON.stringify({ kind: "page", title: "带结构的模板", databaseId: null }),
    });
    assert.equal(created.status, 201, created.text);
    const template = body(created);
    const database = body(
      await send(USER_A, "/api/databases", {
        method: "POST",
        body: JSON.stringify({ pageId: template.pageId, placement: "inline" }),
      }),
    );
    const spare = body(
      await send(USER_A, "/api/databases", {
        method: "POST",
        body: JSON.stringify({ pageId: template.pageId, placement: "inline" }),
      }),
    );
    const note = body(
      await send(USER_A, `/api/databases/${database.id}/properties`, {
        method: "POST",
        body: JSON.stringify({ name: "备注", type: "text" }),
      }),
    );
    const amount = body(
      await send(USER_A, `/api/databases/${database.id}/properties`, {
        method: "POST",
        body: JSON.stringify({ name: "数量", type: "number" }),
      }),
    );
    const beforeOutside = body(await send(USER_A, `/api/databases/${outside.id}`)).properties.length;
    const relation = body(
      await send(USER_A, `/api/databases/${database.id}/properties`, {
        method: "POST",
        body: JSON.stringify({
          name: "外联",
          type: "relation",
          relation: { targetDatabaseId: outside.id, twoWay: true },
        }),
      }),
    );
    assert.equal(relation.relation.twoWay, true);
    const outsideProperties = body(await send(USER_A, `/api/databases/${outside.id}`)).properties.length;
    assert.equal(outsideProperties, beforeOutside + 1);
    const viewed = await send(USER_A, `/api/databases/${database.id}/view`, {
      method: "PUT",
      body: JSON.stringify({
        filters: [{ propertyId: note.id, operator: "equals", value: "红" }],
        sorts: [{ propertyId: amount.id, direction: "asc" }],
        type: "board",
      }),
    });
    assert.equal(viewed.status, 200, viewed.text);
    const row = await send(USER_A, `/api/databases/${database.id}/rows`, {
      method: "POST",
      body: JSON.stringify({ title: "不该跟过去" }),
    });
    assert.equal(row.status, 201, row.text);
    const seeded = await putBlocks(USER_A, template.pageId, [
      block({
        id: nid("struct-db-"),
        sortKey: "a0",
        type: "databaseBlock",
        props: { databaseId: database.id },
        content: null,
      }),
      block({
        id: nid("struct-spare-"),
        sortKey: "a1",
        type: "databaseBlock",
        props: { databaseId: spare.id },
        content: null,
      }),
    ]);
    assert.equal(seeded.status, 200, seeded.text);

    const headers = { "Idempotency-Key": "apply-inline-once" };
    const applied = await send(USER_A, "/api/pages", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "套用带库的页", templateId: template.id }),
    });
    assert.equal(applied.status, 201, applied.text);
    const page = body(applied);
    const again = await send(USER_A, "/api/pages", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "套用带库的页", templateId: template.id }),
    });
    assert.equal(again.status, 201, again.text);
    assert.equal(body(again).id, page.id);
    assert.equal((await pageTitles(USER_A)).filter((item) => item.title === "套用带库的页").length, 1);

    const copyBlocks = await allBlocks(USER_A, page.id);
    assert.equal(copyBlocks.length, 2);
    const copiedIds = copyBlocks.map((item) => item.props.databaseId);
    assert.equal(copiedIds.includes(database.id), false);
    assert.equal(copiedIds.includes(spare.id), false);
    const copiedDatabaseId = copyBlocks.find((item) => item.sortKey === "a0").props.databaseId;
    const copiedSpareId = copyBlocks.find((item) => item.sortKey === "a1").props.databaseId;
    assert.notEqual(copiedDatabaseId, copiedSpareId);
    const copied = body(await send(USER_A, `/api/databases/${copiedDatabaseId}`));
    const copiedNote = copied.properties.find((item) => item.name === "备注");
    const copiedAmount = copied.properties.find((item) => item.name === "数量");
    const copiedRelation = copied.properties.find((item) => item.name === "外联");
    assert.ok(copiedNote);
    assert.ok(copiedAmount);
    assert.ok(copiedRelation);
    assert.notEqual(copiedNote.id, note.id);
    assert.notEqual(copiedAmount.id, amount.id);
    assert.equal(copied.filters[0].propertyId, copiedNote.id);
    assert.equal(copied.filters[0].operator, "equals");
    assert.equal(copied.filters[0].value, "红");
    assert.equal(copied.sorts[0].propertyId, copiedAmount.id);
    assert.equal(copied.sorts[0].direction, "asc");
    assert.equal(copied.type, "board");
    assert.equal(copiedRelation.relation.targetDatabaseId, outside.id);
    assert.equal(copiedRelation.relation.twoWay, false);
    assert.equal(copiedRelation.relation.reversePropertyId, null);
    assert.equal(body(await send(USER_A, `/api/databases/${outside.id}`)).properties.length, outsideProperties);
    const copiedRows = body(await send(USER_A, `/api/databases/${copiedDatabaseId}/rows`));
    assert.deepEqual(copiedRows.rows, []);
    assert.equal(JSON.stringify(copiedRows).includes("不该跟过去"), false);
    assert.deepEqual(body(await send(USER_A, `/api/databases/${copiedSpareId}/rows`)).rows, []);

    const original = body(await send(USER_A, `/api/databases/${database.id}`));
    assert.equal(original.filters[0].propertyId, note.id);
    assert.equal(original.properties.find((item) => item.name === "外联").relation.twoWay, true);
    const originalRows = body(await send(USER_A, `/api/databases/${database.id}/rows?unfiltered=1`));
    assert.equal(originalRows.rows.some((item) => item.title === "不该跟过去"), true);
    const templateBlocks = await allBlocks(USER_A, template.pageId);
    assert.deepEqual(
      templateBlocks.map((item) => item.props.databaseId).sort(),
      [database.id, spare.id].sort(),
    );

    const host = await createPage(USER_A, { title: "要整页存成模板" });
    const hostDatabase = body(
      await send(USER_A, "/api/databases", {
        method: "POST",
        body: JSON.stringify({ pageId: host.id, placement: "inline" }),
      }),
    );
    const hostNote = body(
      await send(USER_A, `/api/databases/${hostDatabase.id}/properties`, {
        method: "POST",
        body: JSON.stringify({ name: "备注", type: "text" }),
      }),
    );
    await send(USER_A, `/api/databases/${hostDatabase.id}/properties`, {
      method: "POST",
      body: JSON.stringify({ name: "数量", type: "number" }),
    });
    const hostView = await send(USER_A, `/api/databases/${hostDatabase.id}/view`, {
      method: "PUT",
      body: JSON.stringify({
        filters: [{ propertyId: hostNote.id, operator: "equals", value: "红" }],
        sorts: [{ propertyId: hostNote.id, direction: "asc" }],
        type: "board",
      }),
    });
    assert.equal(hostView.status, 200, hostView.text);
    const hostRow = await send(USER_A, `/api/databases/${hostDatabase.id}/rows`, {
      method: "POST",
      body: JSON.stringify({ title: "不该跟过去" }),
    });
    assert.equal(hostRow.status, 201, hostRow.text);
    const hostStored = await putBlocks(USER_A, host.id, [
      block({
        id: nid("host-db-"),
        type: "databaseBlock",
        props: { databaseId: hostDatabase.id },
        content: null,
      }),
    ]);
    assert.equal(hostStored.status, 200, hostStored.text);
    const saved = await send(USER_A, `/api/pages/${host.id}/template`, {
      method: "POST",
      headers: { "Idempotency-Key": "save-inline-once" },
      body: JSON.stringify({}),
    });
    assert.equal(saved.status, 201, saved.text);
    const savedTemplate = body(saved);
    const savedBlocks = await allBlocks(USER_A, savedTemplate.pageId);
    assert.equal(savedBlocks.length, 1);
    const savedDatabaseId = savedBlocks[0].props.databaseId;
    assert.notEqual(savedDatabaseId, hostDatabase.id);
    const savedDetail = body(await send(USER_A, `/api/databases/${savedDatabaseId}`));
    const savedNote = savedDetail.properties.find((item) => item.name === "备注");
    assert.ok(savedNote);
    assert.notEqual(savedNote.id, hostNote.id);
    assert.equal(savedDetail.filters[0].propertyId, savedNote.id);
    assert.equal(savedDetail.sorts[0].propertyId, savedNote.id);
    assert.equal(savedDetail.type, "board");
    assert.deepEqual(body(await send(USER_A, `/api/databases/${savedDatabaseId}/rows`)).rows, []);
    const hostBlocks = await allBlocks(USER_A, host.id);
    assert.equal(hostBlocks[0].props.databaseId, hostDatabase.id);
    assert.equal(
      body(await send(USER_A, `/api/databases/${hostDatabase.id}/rows?unfiltered=1`)).rows.some(
        (item) => item.title === "不该跟过去",
      ),
      true,
    );
    const catalog = body(await send(USER_A, "/api/databases?pageSize=50"));
    assert.equal(catalog.databases.some((item) => item.id === savedDatabaseId), false);
    assert.equal(catalog.databases.some((item) => item.id === hostDatabase.id), true);
    assert.equal(catalog.databases.some((item) => item.id === database.id), false);
  });

  test("垃圾箱和数据库清单不出现模板页和模板里的库", async () => {
    const normal = await createPage(USER_A, { title: "会进垃圾箱的普通页" });
    const host = await createPage(USER_A, { title: "普通库宿主" });
    const normalDatabase = body(
      await send(USER_A, "/api/databases", {
        method: "POST",
        body: JSON.stringify({ pageId: host.id, placement: "inline" }),
      }),
    );
    const live = body(
      await send(USER_A, "/api/templates", {
        method: "POST",
        body: JSON.stringify({ kind: "page", title: "模板库宿主", databaseId: null }),
      }),
    );
    const templateDatabase = body(
      await send(USER_A, "/api/databases", {
        method: "POST",
        body: JSON.stringify({ pageId: live.pageId, placement: "inline" }),
      }),
    );
    const blockId = nid("tpl-trash-block-");
    const stored = await putBlocks(USER_A, live.pageId, [block({ id: blockId, content: "模板里丢掉的句子" })]);
    assert.equal(stored.status, 200, stored.text);
    const version = body(stored).blocks.find((item) => item.id === blockId).version;
    const dropped = await putBlocks(USER_A, live.pageId, [], [{ id: blockId, baseVersion: version }]);
    assert.equal(dropped.status, 200, dropped.text);
    const hidden = body(
      await send(USER_A, "/api/templates", {
        method: "POST",
        body: JSON.stringify({ kind: "page", title: "不进垃圾箱的模板", databaseId: null }),
      }),
    );
    const removed = await send(USER_A, `/api/pages/${hidden.pageId}`, { method: "DELETE" });
    assert.equal(removed.status, 200, removed.text);
    const trashed = await send(USER_A, `/api/pages/${normal.id}`, { method: "DELETE" });
    assert.equal(trashed.status, 200, trashed.text);

    const trash = body(await send(USER_A, "/api/trash?pageSize=50"));
    assert.equal(trash.pages.some((item) => item.id === hidden.pageId || item.title === "不进垃圾箱的模板"), false);
    assert.equal(trash.pages.some((item) => item.id === normal.id), true);
    assert.equal(trash.blocks.some((item) => item.id === blockId), false);
    assert.equal(JSON.stringify(trash).includes("模板里丢掉的句子"), false);
    assert.equal(JSON.stringify(trash).includes("不进垃圾箱的模板"), false);

    const catalog = body(await send(USER_A, "/api/databases?pageSize=50"));
    assert.equal(catalog.databases.some((item) => item.id === templateDatabase.id), false);
    assert.equal(catalog.databases.some((item) => item.id === normalDatabase.id), true);
    assert.equal(catalog.databases.some((item) => item.title === "模板库宿主"), false);
  });
});

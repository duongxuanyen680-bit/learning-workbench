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
const DAY = 24 * 60 * 60 * 1000;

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
  if (message === undefined) {
    assert.equal(typeof parsed.error.message, "string");
  } else {
    assert.equal(parsed.error.message, message);
  }
  assert.deepEqual(Object.keys(parsed.error).sort(), ["code", "message"]);
  assert.equal(Object.hasOwn(parsed, "stack"), false);
  assert.equal(result.text.includes("D1_ERROR"), false);
}

function quote(id) {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new Error(`unsafe id ${id}`);
  }
  return `'${id}'`;
}

async function startWorker() {
  return startLocalWorker({ persistDir });
}

async function restart() {
  await worker.stop();
  worker = await startWorker();
}

function d1(sql) {
  return queryLocalSql(persistDir, sql);
}

async function readD1(sql) {
  await worker.stop();
  try {
    return d1(sql);
  } finally {
    worker = await startWorker();
  }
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

function clock(ms) {
  return { [CLOCK]: String(ms) };
}

async function createPage(user, fields = {}, headers) {
  const result = await send(user, "/api/pages", {
    method: "POST",
    headers,
    body: JSON.stringify({ title: "页", ...fields }),
  });
  assert.equal(result.status, 201, result.text);
  return body(result);
}

async function postDatabase(user, pageId, placement) {
  return send(user, "/api/databases", {
    method: "POST",
    body: JSON.stringify({ pageId, placement }),
  });
}

async function createDatabase(user, pageId, placement) {
  const result = await postDatabase(user, pageId, placement);
  assert.equal(result.status, 201, result.text);
  return body(result);
}

async function addProperty(user, databaseId, fields) {
  const result = await send(user, `/api/databases/${databaseId}/properties`, {
    method: "POST",
    body: JSON.stringify(fields),
  });
  assert.equal(result.status, 201, result.text);
  return body(result);
}

async function addRow(user, databaseId, title, headers) {
  const result = await send(user, `/api/databases/${databaseId}/rows`, {
    method: "POST",
    headers,
    body: JSON.stringify({ title }),
  });
  assert.equal(result.status, 201, result.text);
  return body(result);
}

function putCell(user, databaseId, pageId, propertyId, value, headers) {
  return send(user, `/api/databases/${databaseId}/rows/${pageId}/cells`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ propertyId, value }),
  });
}

async function writeCell(user, databaseId, pageId, propertyId, value, headers) {
  const result = await putCell(user, databaseId, pageId, propertyId, value, headers);
  assert.equal(result.status, 200, result.text);
  return body(result);
}

async function databaseOf(user, databaseId) {
  const result = await send(user, `/api/databases/${databaseId}`);
  assert.equal(result.status, 200, result.text);
  return body(result);
}

async function rowsOf(user, databaseId, query = "") {
  const result = await send(user, `/api/databases/${databaseId}/rows${query}`);
  assert.equal(result.status, 200, result.text);
  return body(result);
}

async function workspaceRows(user, databaseId, query = "") {
  const suffix = query === "" ? "" : `&${query.replace(/^\?/, "")}`;
  const result = await send(user, `/api/x-workbench-test-workspace?databaseId=${encodeURIComponent(databaseId)}${suffix}`);
  assert.equal(result.status, 200, result.text);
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

function putBlocks(user, pageId, upserts) {
  return send(user, `/api/pages/${pageId}/blocks`, {
    method: "PUT",
    body: JSON.stringify({ upserts, deletes: [] }),
  });
}

async function uploadReady(user, name) {
  const bytes = new TextEncoder().encode("笔记");
  const reserved = await send(user, "/api/files", {
    method: "POST",
    body: JSON.stringify({ name, contentType: "text/plain", byteCount: bytes.byteLength }),
  });
  assert.equal(reserved.status, 201, reserved.text);
  const posted = body(reserved);
  const put = await send(user, posted.uploadPath, { method: "PUT", body: bytes });
  assert.equal(put.status, 200, put.text);
  return posted.id;
}

function optionId(property, name) {
  const option = property.options.find((item) => item.name === name);
  assert.ok(option, name);
  return option.id;
}

function rowByTitle(page, title) {
  const row = page.rows.find((item) => item.title === title);
  assert.ok(row, title);
  return row;
}

function patchProperty(user, databaseId, propertyId, patch) {
  return send(user, `/api/databases/${databaseId}/properties/${propertyId}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

async function allRows(user, databaseId) {
  const rows = [];
  let cursor = null;
  for (;;) {
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
    const page = await rowsOf(user, databaseId, query);
    rows.push(...page.rows);
    if (!page.nextCursor) {
      return rows;
    }
    cursor = page.nextCursor;
  }
}

function sameLinks(cell, expected) {
  assert.ok(Array.isArray(cell));
  const got = cell.map((item) => `${item.pageId}\t${item.title}`).sort();
  const want = expected.map((item) => `${item.pageId}\t${item.title}`).sort();
  assert.deepEqual(got, want);
}

describe("databases", { concurrency: false }, () => {
  before(async () => {
    previousDir = process.cwd();
    persistDir = await mkdtemp(path.join(tmpdir(), "workbench-databases-"));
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

  test("整页库要求空页，内联库只要未删除的自己的页", async () => {
    const empty = await createPage(USER_A, { title: "空页" });
    const created = await postDatabase(USER_A, empty.id, "page");
    assert.equal(created.status, 201, created.text);
    const database = body(created);
    assert.deepEqual(database, { id: database.id, pageId: empty.id, placement: "page" });
    assertError(await postDatabase(USER_A, empty.id, "page"), 400, "VALIDATION_ERROR", "Page is not empty");

    const busy = await createPage(USER_A, { title: "有块的页" });
    const written = await putBlocks(USER_A, busy.id, [block({ id: "db-block-busy", content: "一段" })]);
    assert.equal(written.status, 200, written.text);
    assertError(await postDatabase(USER_A, busy.id, "page"), 400, "VALIDATION_ERROR", "Page is not empty");
    const inline = await postDatabase(USER_A, busy.id, "inline");
    assert.equal(inline.status, 201, inline.text);
    assert.deepEqual(body(inline), { id: body(inline).id, pageId: busy.id, placement: "inline" });

    const theirs = await createPage(USER_B, { title: "乙的宿主页" });
    const foreignPage = await postDatabase(USER_A, theirs.id, "page");
    assertError(foreignPage, 404, "NOT_FOUND");
    assert.equal(foreignPage.text.includes("乙的宿主页"), false);
    assertError(await postDatabase(USER_A, theirs.id, "inline"), 404, "NOT_FOUND");
  });

  test("十三种属性写入后重启仍读回", async () => {
    const host = await createPage(USER_A, { title: "十三列" });
    const database = await createDatabase(USER_A, host.id, "page");
    const text = await addProperty(USER_A, database.id, { name: "文本", type: "text" });
    const number = await addProperty(USER_A, database.id, { name: "数字", type: "number" });
    const select = await addProperty(USER_A, database.id, {
      name: "单选",
      type: "select",
      options: [{ name: "红" }, { name: "蓝" }],
    });
    const multi = await addProperty(USER_A, database.id, {
      name: "多选",
      type: "multi_select",
      options: [{ name: "甲" }, { name: "乙" }],
    });
    const status = await addProperty(USER_A, database.id, {
      name: "状态",
      type: "status",
      options: [
        { name: "待办", group: "todo" },
        { name: "进行", group: "doing" },
        { name: "完成", group: "done" },
      ],
    });
    const date = await addProperty(USER_A, database.id, { name: "日期", type: "date" });
    const checkbox = await addProperty(USER_A, database.id, { name: "复选", type: "checkbox" });
    const url = await addProperty(USER_A, database.id, { name: "链接", type: "url" });
    const email = await addProperty(USER_A, database.id, { name: "邮箱", type: "email" });
    const phone = await addProperty(USER_A, database.id, { name: "电话", type: "phone" });
    const file = await addProperty(USER_A, database.id, { name: "文件", type: "file" });
    const created = await addProperty(USER_A, database.id, { name: "创建", type: "created_time" });
    const edited = await addProperty(USER_A, database.id, { name: "编辑", type: "edited_time" });
    const fileId = await uploadReady(USER_A, "笔记.txt");
    const origin = Date.UTC(2026, 9, 24, 1, 2, 3);
    const later = origin + 60_000;
    const row = await addRow(USER_A, database.id, "样本", clock(origin));
    assert.equal(Object.hasOwn(row, "databaseId"), false);
    assert.deepEqual(Object.keys(row).sort(), ["createdAt", "icon", "id", "isFavorite", "parentId", "title", "updatedAt", "version"]);
    assert.equal(row.parentId, host.id);

    await writeCell(USER_A, database.id, row.id, text.id, "你好", clock(later));
    await writeCell(USER_A, database.id, row.id, number.id, 12.5, clock(later));
    await writeCell(USER_A, database.id, row.id, select.id, optionId(select, "红"), clock(later));
    await writeCell(USER_A, database.id, row.id, multi.id, [optionId(multi, "乙"), optionId(multi, "甲"), optionId(multi, "甲")], clock(later));
    await writeCell(USER_A, database.id, row.id, status.id, optionId(status, "进行"), clock(later));
    await writeCell(USER_A, database.id, row.id, date.id, "2026-10-24", clock(later));
    await writeCell(USER_A, database.id, row.id, checkbox.id, true, clock(later));
    await writeCell(USER_A, database.id, row.id, url.id, "https://example.com/a", clock(later));
    await writeCell(USER_A, database.id, row.id, email.id, "a@example.com", clock(later));
    await writeCell(USER_A, database.id, row.id, phone.id, "+86 10-1234", clock(later));
    await writeCell(USER_A, database.id, row.id, file.id, fileId, clock(later));

    const blank = await addRow(USER_A, database.id, "空多选", clock(origin));
    const first = await rowsOf(USER_A, database.id);
    const sample = rowByTitle(first, "样本");
    const emptyMulti = rowByTitle(first, "空多选");
    assert.equal(sample.createdAt, row.createdAt);
    assert.notEqual(sample.updatedAt, row.createdAt);
    assert.deepEqual(sample.cells, {
      [text.id]: "你好",
      [number.id]: 12.5,
      [select.id]: optionId(select, "红"),
      [multi.id]: [optionId(multi, "乙"), optionId(multi, "甲")],
      [status.id]: optionId(status, "进行"),
      [date.id]: "2026-10-24",
      [checkbox.id]: true,
      [url.id]: "https://example.com/a",
      [email.id]: "a@example.com",
      [phone.id]: "+86 10-1234",
      [file.id]: { fileId, name: "笔记.txt" },
      [created.id]: sample.createdAt,
      [edited.id]: sample.updatedAt,
    });
    assert.deepEqual(emptyMulti.cells[multi.id], []);
    assert.equal(status.options.find((item) => item.name === "进行").group, "doing");

    await restart();
    const again = await rowsOf(USER_A, database.id);
    assert.deepEqual(again, first);
    const detail = await databaseOf(USER_A, database.id);
    assert.equal(detail.placement, "page");
    assert.equal(detail.properties.find((item) => item.id === status.id).options.find((item) => item.name === "完成").group, "done");
    assert.deepEqual(detail.filters, []);
    assert.deepEqual(detail.sorts, []);
  });

  test("非法值被拒且旧值还在，创建时间不能写", async () => {
    const host = await createPage(USER_A, { title: "校验页" });
    const database = await createDatabase(USER_A, host.id, "page");
    const text = await addProperty(USER_A, database.id, { name: "文本", type: "text" });
    const number = await addProperty(USER_A, database.id, { name: "数字", type: "number" });
    const select = await addProperty(USER_A, database.id, { name: "单选", type: "select", options: [{ name: "红" }] });
    const date = await addProperty(USER_A, database.id, { name: "日期", type: "date" });
    const checkbox = await addProperty(USER_A, database.id, { name: "复选", type: "checkbox" });
    const url = await addProperty(USER_A, database.id, { name: "链接", type: "url" });
    const email = await addProperty(USER_A, database.id, { name: "邮箱", type: "email" });
    const phone = await addProperty(USER_A, database.id, { name: "电话", type: "phone" });
    const file = await addProperty(USER_A, database.id, { name: "文件", type: "file" });
    const created = await addProperty(USER_A, database.id, { name: "创建", type: "created_time" });
    const edited = await addProperty(USER_A, database.id, { name: "编辑", type: "edited_time" });
    const ownFile = await uploadReady(USER_A, "自己的.txt");
    const theirFile = await uploadReady(USER_B, "别人的.txt");
    const pending = await send(USER_A, "/api/files", {
      method: "POST",
      body: JSON.stringify({ name: "还没传.txt", contentType: "text/plain", byteCount: 1 }),
    });
    assert.equal(pending.status, 201, pending.text);
    const origin = Date.UTC(2026, 9, 24, 2, 0, 0);
    const later = origin + 5 * 60_000;
    const row = await addRow(USER_A, database.id, "旧值", clock(origin));
    await writeCell(USER_A, database.id, row.id, text.id, "保持", clock(origin));
    await writeCell(USER_A, database.id, row.id, number.id, 12.5, clock(origin));
    await writeCell(USER_A, database.id, row.id, select.id, optionId(select, "红"), clock(origin));
    await writeCell(USER_A, database.id, row.id, date.id, "2026-10-24", clock(origin));
    await writeCell(USER_A, database.id, row.id, checkbox.id, true, clock(origin));
    await writeCell(USER_A, database.id, row.id, url.id, "https://example.com/kept", clock(origin));
    await writeCell(USER_A, database.id, row.id, email.id, "a@example.com", clock(origin));
    await writeCell(USER_A, database.id, row.id, phone.id, "+86 10-1234", clock(origin));
    await writeCell(USER_A, database.id, row.id, file.id, ownFile, clock(origin));
    const before = await rowsOf(USER_A, database.id);

    const rejected = [
      [number.id, "12"],
      [number.id, 1e16],
      [date.id, "2026-02-31"],
      [date.id, "2026-13-01"],
      [url.id, "javascript:alert(1)"],
      [url.id, "data:text/plain,hi"],
      [url.id, "https://user:pass@example.com/a"],
      [email.id, "a @b.com"],
      [email.id, "ab.com"],
      [email.id, "a@b@c.com"],
      [phone.id, "abc"],
      [checkbox.id, "true"],
      [select.id, "missing-option"],
      [file.id, body(pending).id],
      [file.id, theirFile],
    ];
    for (const [propertyId, value] of rejected) {
      assertError(await putCell(USER_A, database.id, row.id, propertyId, value, clock(later)), 400, "VALIDATION_ERROR", "Invalid property value");
    }
    assertError(await putCell(USER_A, database.id, row.id, created.id, "2026-10-24", clock(later)), 400, "VALIDATION_ERROR", "Property is read-only");
    assertError(await putCell(USER_A, database.id, row.id, created.id, null, clock(later)), 400, "VALIDATION_ERROR", "Property is read-only");
    assertError(await putCell(USER_A, database.id, row.id, edited.id, null, clock(later)), 400, "VALIDATION_ERROR", "Property is read-only");
    assert.deepEqual(await rowsOf(USER_A, database.id), before);

    const stripped = await writeCell(USER_A, database.id, row.id, text.id, "a\u0007b", clock(later));
    assert.equal(stripped.cells[text.id], "ab");
    assert.equal(stripped.createdAt, row.createdAt);
    assert.notEqual(stripped.updatedAt, row.updatedAt);
    assert.equal(stripped.cells[created.id], stripped.createdAt);
    assert.equal(stripped.cells[edited.id], stripped.updatedAt);
    assert.equal(stripped.cells[number.id], 12.5);
    assert.equal(stripped.cells[url.id], "https://example.com/kept");
    const missingRow = await putCell(USER_A, database.id, "missing-row", number.id, 1);
    assertError(missingRow, 404, "NOT_FOUND");
    assert.equal(missingRow.text.includes("旧值"), false);
  });

  test("两个 AND 条件只留下同时满足的行", async () => {
    const host = await createPage(USER_A, { title: "筛选页" });
    const database = await createDatabase(USER_A, host.id, "page");
    const text = await addProperty(USER_A, database.id, { name: "颜色", type: "text" });
    const number = await addProperty(USER_A, database.id, { name: "数量", type: "number" });
    const both = await addRow(USER_A, database.id, "同时");
    const onlyText = await addRow(USER_A, database.id, "只红");
    const onlyNumber = await addRow(USER_A, database.id, "只一");
    const neither = await addRow(USER_A, database.id, "都不是");
    const blank = await addRow(USER_A, database.id, "没写");
    await writeCell(USER_A, database.id, both.id, text.id, "红");
    await writeCell(USER_A, database.id, both.id, number.id, 1);
    await writeCell(USER_A, database.id, onlyText.id, text.id, "红");
    await writeCell(USER_A, database.id, onlyText.id, number.id, 2);
    await writeCell(USER_A, database.id, onlyNumber.id, text.id, "蓝");
    await writeCell(USER_A, database.id, onlyNumber.id, number.id, 1);
    await writeCell(USER_A, database.id, neither.id, text.id, "蓝");
    const saved = await send(USER_A, `/api/databases/${database.id}/view`, {
      method: "PUT",
      body: JSON.stringify({
        filters: [
          { propertyId: text.id, operator: "equals", value: "红" },
          { propertyId: number.id, operator: "eq", value: 1 },
        ],
        sorts: [],
      }),
    });
    assert.equal(saved.status, 200, saved.text);
    const filtered = await rowsOf(USER_A, database.id);
    assert.deepEqual(filtered.rows.map((row) => row.title), ["同时"]);
    assert.equal(filtered.rows[0].cells[text.id], "红");
    assert.equal(filtered.rows[0].cells[number.id], 1);

    const emptyOnly = await send(USER_A, `/api/databases/${database.id}/view`, {
      method: "PUT",
      body: JSON.stringify({
        filters: [{ propertyId: text.id, operator: "is_empty" }],
        sorts: [],
      }),
    });
    assert.equal(emptyOnly.status, 200, emptyOnly.text);
    const emptied = await rowsOf(USER_A, database.id);
    assert.deepEqual(emptied.rows.map((row) => row.title), [blank.title]);
    const unknown = await send(USER_A, `/api/databases/${database.id}/view`, {
      method: "PUT",
      body: JSON.stringify({
        filters: [{ propertyId: text.id, operator: "eq", value: "红" }],
        sorts: [],
      }),
    });
    assertError(unknown, 400, "VALIDATION_ERROR", "Invalid view");
    assert.deepEqual((await databaseOf(USER_A, database.id)).filters, [{ propertyId: text.id, operator: "is_empty" }]);
  });

  test("两级排序在第一键相同时按第二键排，空值在最后，再以行 id 稳定", async () => {
    const host = await createPage(USER_A, { title: "排序页" });
    const database = await createDatabase(USER_A, host.id, "page");
    const number = await addProperty(USER_A, database.id, { name: "数量", type: "number" });
    const text = await addProperty(USER_A, database.id, { name: "备注", type: "text" });
    const titled = [
      ["低甲", 1, "m"],
      ["低乙", 1, "m"],
      ["低丙", 1, "z"],
      ["高", 2, "a"],
      ["空", null, "a"],
    ];
    for (const [title, amount, note] of titled) {
      const row = await addRow(USER_A, database.id, title);
      if (amount !== null) {
        await writeCell(USER_A, database.id, row.id, number.id, amount);
      }
      await writeCell(USER_A, database.id, row.id, text.id, note);
    }
    const putSort = (direction) =>
      send(USER_A, `/api/databases/${database.id}/view`, {
        method: "PUT",
        body: JSON.stringify({
          filters: [],
          sorts: [
            { propertyId: number.id, direction },
            { propertyId: text.id, direction: "asc" },
          ],
        }),
      });
    assert.equal((await putSort("asc")).status, 200);
    const ascending = await rowsOf(USER_A, database.id);
    const low = ascending.rows.filter((row) => row.cells[number.id] === 1 && row.cells[text.id] === "m");
    assert.equal(low.length, 2);
    assert.equal(low[0].id < low[1].id, true);
    assert.deepEqual(
      ascending.rows.map((row) => row.title),
      [low[0].title, low[1].title, "低丙", "高", "空"],
    );
    assert.equal(ascending.rows.at(-1).cells[number.id], null);

    assert.equal((await putSort("desc")).status, 200);
    const descending = await rowsOf(USER_A, database.id);
    const ties = descending.rows.filter((row) => row.cells[number.id] === 1 && row.cells[text.id] === "m");
    assert.deepEqual(
      descending.rows.map((row) => row.title),
      ["高", ties[0].title, ties[1].title, "低丙", "空"],
    );
    assert.equal(ties[0].id < ties[1].id, true);
    assert.equal(descending.rows.at(-1).title, "空");
  });

  test("视图保存后重启仍是那份筛选和排序，行序跟着变", async () => {
    const host = await createPage(USER_A, { title: "视图页" });
    const database = await createDatabase(USER_A, host.id, "page");
    const number = await addProperty(USER_A, database.id, { name: "数量", type: "number" });
    const first = await addRow(USER_A, database.id, "一");
    const second = await addRow(USER_A, database.id, "二");
    const third = await addRow(USER_A, database.id, "三");
    const initial = (await rowsOf(USER_A, database.id)).rows.map((row) => row.id);
    const byId = new Map([first, second, third].map((row) => [row.id, row]));
    const amounts = [3, 2, 1];
    initial.forEach((id, index) => {
      amounts[index] = { id, amount: 3 - index };
    });
    for (const item of amounts) {
      await writeCell(USER_A, database.id, item.id, number.id, item.amount);
    }
    const config = {
      filters: [{ propertyId: number.id, operator: "gt", value: 0 }],
      sorts: [{ propertyId: number.id, direction: "asc" }],
    };
    const saved = await send(USER_A, `/api/databases/${database.id}/view`, {
      method: "PUT",
      body: JSON.stringify(config),
    });
    assert.equal(saved.status, 200, saved.text);
    assert.deepEqual(body(saved), config);
    const ordered = (await rowsOf(USER_A, database.id)).rows.map((row) => row.id);
    assert.deepEqual(ordered, [...initial].reverse());
    assert.notDeepEqual(ordered, initial);
    assert.equal(byId.has(ordered[0]), true);

    await restart();
    assert.deepEqual(await databaseOf(USER_A, database.id).then((detail) => ({ filters: detail.filters, sorts: detail.sorts })), config);
    assert.deepEqual((await rowsOf(USER_A, database.id)).rows.map((row) => row.id), ordered);
  });

  test("驾驶舱读到的行和公开列表一致，并吃进同一个视图筛选", async () => {
    const host = await createPage(USER_A, { title: "驾驶舱页" });
    const database = await createDatabase(USER_A, host.id, "inline");
    const text = await addProperty(USER_A, database.id, { name: "颜色", type: "text" });
    const kept = await addRow(USER_A, database.id, "留下");
    const dropped = await addRow(USER_A, database.id, "滤掉");
    await writeCell(USER_A, database.id, kept.id, text.id, "红");
    await writeCell(USER_A, database.id, dropped.id, text.id, "蓝");
    const open = await rowsOf(USER_A, database.id);
    const cockpit = await workspaceRows(USER_A, database.id);
    assert.deepEqual(cockpit, open);
    const saved = await send(USER_A, `/api/databases/${database.id}/view`, {
      method: "PUT",
      body: JSON.stringify({
        filters: [{ propertyId: text.id, operator: "equals", value: "红" }],
        sorts: [],
      }),
    });
    assert.equal(saved.status, 200, saved.text);
    const listed = await rowsOf(USER_A, database.id);
    const filtered = await workspaceRows(USER_A, database.id);
    assert.deepEqual(filtered, listed);
    assert.deepEqual(listed.rows.map((row) => row.id), [kept.id]);
    assert.equal(listed.rows[0].title, "留下");
    assert.equal(listed.rows[0].cells[text.id], "红");
    assert.equal(JSON.stringify(filtered).includes("滤掉"), false);
  });

  test("别人用这个库的 id 读取、建行、改格、改视图、删列都是 404", async () => {
    const host = await createPage(USER_A, { title: "甲的库页" });
    const database = await createDatabase(USER_A, host.id, "page");
    const text = await addProperty(USER_A, database.id, { name: "文本", type: "text" });
    const file = await addProperty(USER_A, database.id, { name: "文件", type: "file" });
    const secret = await addRow(USER_A, database.id, "甲的机密行");
    const ownFile = await uploadReady(USER_A, "甲的文件.txt");
    await writeCell(USER_A, database.id, secret.id, text.id, "机密格子");
    await writeCell(USER_A, database.id, secret.id, file.id, ownFile);
    const attempts = [
      send(USER_B, `/api/databases/${database.id}`),
      send(USER_B, `/api/databases/${database.id}/rows`),
      send(USER_B, `/api/databases/${database.id}/rows`, {
        method: "POST",
        body: JSON.stringify({ title: "乙想插入" }),
      }),
      putCell(USER_B, database.id, secret.id, text.id, "改掉"),
      send(USER_B, `/api/databases/${database.id}/view`, {
        method: "PUT",
        body: JSON.stringify({ filters: [], sorts: [] }),
      }),
      send(USER_B, `/api/databases/${database.id}/properties/${text.id}`, { method: "DELETE" }),
    ];
    for (const attempt of await Promise.all(attempts)) {
      assertError(attempt, 404, "NOT_FOUND");
      assert.equal(attempt.text.includes("甲的机密行"), false);
      assert.equal(attempt.text.includes("机密格子"), false);
    }
    const still = await rowsOf(USER_A, database.id);
    assert.equal(rowByTitle(still, "甲的机密行").cells[text.id], "机密格子");

    const otherHost = await createPage(USER_B, { title: "乙自己的页" });
    const other = await createDatabase(USER_B, otherHost.id, "page");
    const otherFile = await addProperty(USER_B, other.id, { name: "文件", type: "file" });
    const otherRow = await addRow(USER_B, other.id, "乙的行");
    const own = await uploadReady(USER_B, "乙的文件.txt");
    await writeCell(USER_B, other.id, otherRow.id, otherFile.id, own);
    assertError(
      await putCell(USER_B, other.id, otherRow.id, otherFile.id, ownFile),
      400,
      "VALIDATION_ERROR",
      "Invalid property value",
    );
    const kept = await rowsOf(USER_B, other.id);
    assert.deepEqual(rowByTitle(kept, "乙的行").cells[otherFile.id], { fileId: own, name: "乙的文件.txt" });
  });

  test("建出的行不在页面列表里，直接打开仍是 200，也不能挪走", async () => {
    const host = await createPage(USER_A, { title: "行的宿主" });
    const other = await createPage(USER_A, { title: "别的页" });
    const database = await createDatabase(USER_A, host.id, "page");
    const rows = [
      await addRow(USER_A, database.id, "行一"),
      await addRow(USER_A, database.id, "行二"),
      await addRow(USER_A, database.id, "行三"),
    ];
    const listed = await send(USER_A, "/api/pages");
    assert.equal(listed.status, 200, listed.text);
    for (const row of rows) {
      assert.equal(listed.text.includes(row.id), false);
      const opened = await send(USER_A, `/api/pages/${row.id}`);
      assert.equal(opened.status, 200, opened.text);
      const page = body(opened);
      assert.equal(page.title, row.title);
      assert.equal(page.parentId, host.id);
      assert.equal(Object.hasOwn(page, "databaseId"), false);
    }
    const moved = await send(USER_A, `/api/pages/${rows[0].id}/move`, {
      method: "POST",
      body: JSON.stringify({ parentId: other.id, beforeId: null }),
    });
    assertError(moved, 400, "VALIDATION_ERROR", "Database row cannot be moved");
    const stayed = await send(USER_A, `/api/pages/${rows[0].id}`);
    assert.equal(body(stayed).parentId, host.id);
    const nested = await send(USER_A, "/api/pages", {
      method: "POST",
      body: JSON.stringify({ title: "不该挂上", parentId: rows[1].id }),
    });
    assertError(nested, 404, "NOT_FOUND");
    const afterMove = await send(USER_A, "/api/pages");
    assert.equal(afterMove.text.includes(rows[1].id), false);
  });

  test("06 复制内联库、属性、行正文和单元格，复制中途失败不留下副本", async () => {
    const host = await createPage(USER_A, { title: "整页原子复制" });
    const db = await createDatabase(USER_A, host.id, "inline");
    const prop = await addProperty(USER_A, db.id, { name: "摘要", type: "text" });
    const number = await addProperty(USER_A, db.id, { name: "数量", type: "number" });
    const doubled = await addProperty(USER_A, db.id, {
      name: "翻倍", type: "formula", formula: { source: 'prop("数量") * 2' },
    });
    const row = await addRow(USER_A, db.id, "复制行");
    await writeCell(USER_A, db.id, row.id, number.id, 3);
    assert.equal(rowByTitle(await rowsOf(USER_A, db.id), "复制行").cells[doubled.id], 6);
    await writeCell(USER_A, db.id, row.id, prop.id, "原值");
    assert.equal((await putBlocks(USER_A, row.id, [block({ id: "copy-row-text", content: "行内文字" })])).status, 200);
    assert.equal((await putBlocks(USER_A, host.id, [block({
      id: "copy-db", type: "databaseBlock", props: { databaseId: db.id }, content: null,
    })])).status, 200);
    const copy = () => send(USER_A, `/api/pages/${host.id}/duplicate`, { method: "POST" });
    assertError(await send(USER_B, `/api/pages/${host.id}/duplicate`, { method: "POST" }), 404, "NOT_FOUND");
    const counts = () => queryLocalSql(persistDir, `SELECT
      (SELECT count(*) FROM pages) AS pages, (SELECT count(*) FROM databases) AS db,
      (SELECT count(*) FROM blocks) AS blocks, (SELECT count(*) FROM search_docs) AS docs`);
    const before = counts();
    queryLocalSql(persistDir, `CREATE TRIGGER fail_copy BEFORE INSERT ON page_properties
      BEGIN SELECT RAISE(ABORT, 'simulated cell failure'); END`);
    try {
      assert.equal((await copy()).status, 500);
      assert.deepEqual(counts(), before);
    } finally {
      queryLocalSql(persistDir, "DROP TRIGGER fail_copy");
    }
    const copied = await copy();
    assert.equal(copied.status, 201, copied.text);
    const blocks = body(await send(USER_A, `/api/pages/${body(copied).id}/blocks`)).blocks;
    const nextId = blocks[0].props.databaseId;
    assert.notEqual(nextId, db.id);
    const next = rowByTitle(await rowsOf(USER_A, nextId), "复制行");
    assert.notEqual(next.id, row.id);
    const columns = (await databaseOf(USER_A, nextId)).properties;
    const nextProp = columns.find((col) => col.name === "摘要").id;
    const nextNumber = columns.find((col) => col.name === "数量").id;
    const nextFormula = columns.find((col) => col.name === "翻倍");
    assert.notEqual(nextNumber, number.id);
    assert.notEqual(nextFormula.id, doubled.id);
    assert.equal(next.cells[nextFormula.id], 6);
    assert.equal(nextFormula.formula.source, 'prop("数量") * 2');
    await writeCell(USER_A, nextId, next.id, nextNumber, 7);
    assert.equal(rowByTitle(await rowsOf(USER_A, nextId), "复制行").cells[nextFormula.id], 14);
    assert.equal(rowByTitle(await rowsOf(USER_A, db.id), "复制行").cells[doubled.id], 6);
    assert.notEqual(nextProp, prop.id);
    assert.equal(next.cells[nextProp], "原值");
    assert.match((await send(USER_A, `/api/pages/${next.id}/blocks`)).text, /行内文字/);
    await writeCell(USER_A, nextId, next.id, nextProp, "改副本");
    assert.equal(rowByTitle(await rowsOf(USER_A, db.id), "复制行").cells[prop.id], "原值");
    await send(USER_A, `/api/pages/${host.id}`, { method: "DELETE" });
    assertError(await send(USER_A, `/api/trash/${host.id}`, { method: "DELETE" }), 409, "CONFLICT");
  });

  test("彻底删除宿主后数据库、属性和行都没了，别人的时钟清不掉", async () => {
    const origin = Date.UTC(2026, 0, 1);
    const host = await createPage(USER_A, { title: "将被清掉" }, clock(origin));
    const database = await createDatabase(USER_A, host.id, "page");
    const text = await addProperty(USER_A, database.id, { name: "文本", type: "text" });
    const row = await addRow(USER_A, database.id, "库里的行", clock(origin));
    await writeCell(USER_A, database.id, row.id, text.id, "还在", clock(origin));
    const trashed = await send(USER_A, `/api/pages/${host.id}`, { method: "DELETE", headers: clock(origin) });
    assert.equal(trashed.status, 200, trashed.text);
    assertError(await send(USER_A, `/api/databases/${database.id}`), 404, "NOT_FOUND");

    const otherClock = await send(USER_B, "/api/trash", { headers: clock(origin + 31 * DAY) });
    assert.equal(otherClock.status, 200, otherClock.text);
    const survived = await readD1(
      `SELECT
         (SELECT COUNT(*) FROM databases WHERE id = ${quote(database.id)}) AS databases,
         (SELECT COUNT(*) FROM database_properties WHERE id = ${quote(text.id)}) AS properties,
         (SELECT COUNT(*) FROM database_views WHERE database_id = ${quote(database.id)}) AS views,
         (SELECT COUNT(*) FROM pages WHERE id = ${quote(row.id)}) AS rows,
         (SELECT COUNT(*) FROM page_properties WHERE page_id = ${quote(row.id)}) AS cells`,
    );
    assert.deepEqual(survived, [{ databases: 1, properties: 1, views: 1, rows: 1, cells: 1 }]);

    const purged = await send(USER_A, `/api/trash/${host.id}`, { method: "DELETE" });
    assert.deepEqual(body(purged), { id: host.id, deleted: true });
    const gone = await readD1(
      `SELECT
         (SELECT COUNT(*) FROM databases WHERE id = ${quote(database.id)}) AS databases,
         (SELECT COUNT(*) FROM database_properties WHERE database_id = ${quote(database.id)}) AS properties,
         (SELECT COUNT(*) FROM database_views WHERE database_id = ${quote(database.id)}) AS views,
         (SELECT COUNT(*) FROM pages WHERE id IN (${quote(host.id)}, ${quote(row.id)})) AS pages,
         (SELECT COUNT(*) FROM page_properties WHERE page_id = ${quote(row.id)}) AS cells`,
    );
    assert.deepEqual(gone, [{ databases: 0, properties: 0, views: 0, pages: 0, cells: 0 }]);
    assertError(await send(USER_A, `/api/pages/${row.id}`), 404, "NOT_FOUND");
  });

  test("删掉还在用的选项会清单元格，删列会带走单元格和视图条件", async () => {
    const host = await createPage(USER_A, { title: "列页" });
    const database = await createDatabase(USER_A, host.id, "page");
    const select = await addProperty(USER_A, database.id, {
      name: "单选",
      type: "select",
      options: [{ name: "红" }, { name: "蓝" }],
    });
    const text = await addProperty(USER_A, database.id, { name: "文本", type: "text" });
    const row = await addRow(USER_A, database.id, "有选项");
    await writeCell(USER_A, database.id, row.id, select.id, optionId(select, "红"));
    await writeCell(USER_A, database.id, row.id, text.id, "留下文字");
    const blue = select.options.find((item) => item.name === "蓝");
    const patched = await send(USER_A, `/api/databases/${database.id}/properties/${select.id}`, {
      method: "PATCH",
      body: JSON.stringify({ options: [{ id: blue.id, name: "蓝" }] }),
    });
    assert.equal(patched.status, 200, patched.text);
    assert.deepEqual(body(patched).options, [{ id: blue.id, name: "蓝" }]);
    const cleared = await rowsOf(USER_A, database.id);
    assert.equal(rowByTitle(cleared, "有选项").cells[select.id], null);
    assert.equal(rowByTitle(cleared, "有选项").cells[text.id], "留下文字");

    const viewed = await send(USER_A, `/api/databases/${database.id}/view`, {
      method: "PUT",
      body: JSON.stringify({
        filters: [{ propertyId: text.id, operator: "equals", value: "留下文字" }],
        sorts: [{ propertyId: text.id, direction: "asc" }],
      }),
    });
    assert.equal(viewed.status, 200, viewed.text);
    const removed = await send(USER_A, `/api/databases/${database.id}/properties/${text.id}`, { method: "DELETE" });
    assert.deepEqual(body(removed), { id: text.id, deleted: true });
    const detail = await databaseOf(USER_A, database.id);
    assert.equal(detail.properties.some((item) => item.id === text.id), false);
    assert.deepEqual(detail.filters, []);
    assert.deepEqual(detail.sorts, []);
    const after = await rowsOf(USER_A, database.id);
    assert.equal(Object.hasOwn(after.rows[0].cells, text.id), false);
    assert.equal(after.rows[0].cells[select.id], null);
  });

  test("内联数据库块只能指向这一页上的内联库", async () => {
    const host = await createPage(USER_A, { title: "块宿主" });
    const other = await createPage(USER_A, { title: "另一页" });
    const full = await createDatabase(USER_A, host.id, "page");
    const inline = await createDatabase(USER_A, host.id, "inline");
    const elsewhere = await createDatabase(USER_A, other.id, "inline");
    const foreignHost = await createPage(USER_B, { title: "乙的内联页" });
    const foreign = await createDatabase(USER_B, foreignHost.id, "inline");
    const rejected = await putBlocks(USER_A, host.id, [
      block({ id: "db-block-full", type: "databaseBlock", props: { databaseId: full.id }, content: null }),
    ]);
    assertError(rejected, 400, "VALIDATION_ERROR", "Database block is not allowed");
    const placed = await putBlocks(USER_A, host.id, [
      block({ id: "db-block-inline", type: "databaseBlock", props: { databaseId: inline.id }, content: null }),
    ]);
    assert.equal(placed.status, 200, placed.text);
    assert.equal(body(placed).blocks[0].props.databaseId, inline.id);
    const again = await putBlocks(USER_A, host.id, [
      block({
        id: "db-block-inline",
        type: "databaseBlock",
        props: { databaseId: inline.id },
        content: null,
        baseVersion: 1,
      }),
    ]);
    assert.equal(again.status, 200, again.text);
    assert.equal(body(again).blocks[0].version, 2);
    const wrongPage = await putBlocks(USER_A, host.id, [
      block({ id: "db-block-else", type: "databaseBlock", props: { databaseId: elsewhere.id }, content: null }),
    ]);
    assertError(wrongPage, 400, "VALIDATION_ERROR", "Database block is not allowed");
    const stolen = await putBlocks(USER_A, host.id, [
      block({ id: "db-block-stolen", type: "databaseBlock", props: { databaseId: foreign.id }, content: null }),
    ]);
    assertError(stolen, 400, "VALIDATION_ERROR", "Database block is not allowed");
    assert.equal(stolen.text.includes("乙的内联页"), false);
    const listed = await send(USER_A, `/api/pages/${host.id}/blocks`);
    assert.equal(listed.status, 200, listed.text);
    assert.equal(body(listed).blocks.some((item) => item.props.databaseId === inline.id), true);
    assert.equal(listed.text.includes(elsewhere.id), false);
  });

  test("一次删掉内联数据库块，行和块一起进垃圾箱，恢复只带回这次的行", async () => {
    const host = await createPage(USER_A, { title: "内联宿主" });
    const inline = await createDatabase(USER_A, host.id, "inline");
    const shown = await addRow(USER_A, inline.id, "看得见");
    const hidden = await addRow(USER_A, inline.id, "藏起来");
    const placed = await putBlocks(USER_A, host.id, [
      block({ id: "db-block-gone", type: "databaseBlock", props: { databaseId: inline.id }, content: null }),
    ]);
    assert.equal(placed.status, 200, placed.text);
    const removed = await send(USER_A, `/api/pages/${host.id}/blocks`, {
      method: "PUT",
      body: JSON.stringify({ upserts: [], deletes: [{ id: "db-block-gone", baseVersion: 1 }] }),
    });
    assert.equal(removed.status, 200, removed.text);
    const listed = body(await send(USER_A, `/api/pages/${host.id}/blocks`));
    assert.equal(listed.blocks.some((item) => item.id === "db-block-gone"), false);
    const trash = body(await send(USER_A, "/api/trash"));
    assert.equal(trash.pages.some((item) => item.id === host.id), false);
    assert.equal(trash.pages.some((item) => item.id === shown.id), true);
    assert.equal(trash.pages.some((item) => item.id === hidden.id), true);
    assert.equal(trash.blocks.some((item) => item.id === "db-block-gone"), true);
    const marks = await readD1(`SELECT id, trash_block_id FROM pages WHERE id IN (${quote(shown.id)}, ${quote(hidden.id)})`);
    assert.equal(marks.length, 2);
    assert.equal(marks.every((row) => row.trash_block_id === "db-block-gone"), true);
    const stolen = await send(USER_B, "/api/trash/blocks/db-block-gone/restore", { method: "POST" });
    assertError(stolen, 404, "NOT_FOUND");
    assert.equal(stolen.text.includes("看得见"), false);
    const restored = await send(USER_A, "/api/trash/blocks/db-block-gone/restore", { method: "POST" });
    assert.equal(restored.status, 200, restored.text);
    const again = await send(USER_A, "/api/trash/blocks/db-block-gone/restore", { method: "POST" });
    assert.equal(again.status, 200, again.text);
    const back = body(await send(USER_A, `/api/pages/${host.id}/blocks`));
    assert.equal(back.blocks.some((item) => item.id === "db-block-gone"), true);
    const rows = body(await send(USER_A, `/api/databases/${inline.id}/rows?pageSize=50`));
    assert.equal(rows.rows.some((item) => item.id === shown.id), true);
    assert.equal(rows.rows.some((item) => item.id === hidden.id), true);
    const cleared = await readD1(
      `SELECT id,
         CASE WHEN trash_block_id IS NULL THEN 1 ELSE 0 END AS cleared,
         CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END AS live
       FROM pages WHERE id IN (${quote(shown.id)}, ${quote(hidden.id)})`,
    );
    assert.equal(cleared.length, 2, JSON.stringify(cleared));
    assert.equal(cleared.every((row) => row.cleared === 1 && row.live === 1), true, JSON.stringify(cleared));
    const removedAgain = await send(USER_A, `/api/pages/${host.id}/blocks`, {
      method: "PUT",
      body: JSON.stringify({ upserts: [], deletes: [{ id: "db-block-gone", baseVersion: back.blocks.find((item) => item.id === "db-block-gone").version }] }),
    });
    assert.equal(removedAgain.status, 200, removedAgain.text);
    const purged = await send(USER_A, "/api/trash/blocks/db-block-gone", { method: "DELETE" });
    assertError(purged, 409, "CONFLICT");
    const left = body(await send(USER_A, "/api/trash"));
    assert.equal(left.blocks.some((item) => item.id === "db-block-gone"), true);
    assert.equal(left.pages.some((item) => item.id === shown.id), true);
    assert.equal(left.pages.some((item) => item.id === hidden.id), true);
  });

  test("页已经变成数据库后，不能把内容块恢复回去", async () => {
    const host = await createPage(USER_A, { title: "将变成库" });
    const placed = await putBlocks(USER_A, host.id, [block({ id: "blk-before-db", content: "先写的句子" })]);
    assert.equal(placed.status, 200, placed.text);
    const dropped = await send(USER_A, `/api/pages/${host.id}/blocks`, {
      method: "PUT",
      body: JSON.stringify({ upserts: [], deletes: [{ id: "blk-before-db", baseVersion: 1 }] }),
    });
    assert.equal(dropped.status, 200, dropped.text);
    await createDatabase(USER_A, host.id, "page");
    const refused = await send(USER_A, "/api/trash/blocks/blk-before-db/restore", { method: "POST" });
    assertError(refused, 409, "CONFLICT", "Host page is a database");
    const trash = body(await send(USER_A, "/api/trash"));
    assert.equal(trash.blocks.some((item) => item.id === "blk-before-db"), true);
    const listed = body(await send(USER_A, `/api/pages/${host.id}/blocks`));
    assert.equal(listed.blocks.some((item) => item.id === "blk-before-db"), false);
  });

  test("不认识的旧视图配置当成没有筛选和排序", async () => {
    const host = await createPage(USER_A, { title: "旧配置页" });
    const database = await createDatabase(USER_A, host.id, "page");
    const row = await addRow(USER_A, database.id, "旧行还在");
    await worker.stop();
    d1(`UPDATE database_views SET config_json = '{"columns":["a"]}' WHERE user_id = 'usr_test_a' AND database_id = ${quote(database.id)}`);
    d1("INSERT INTO databases (user_id, id) VALUES ('usr_test_a', 'legacy-db-columns')");
    d1("INSERT INTO database_views (user_id, id, database_id, type, config_json) VALUES ('usr_test_a', 'legacy-view-columns', 'legacy-db-columns', 'table', '{\"columns\":[\"a\"]}')");
    worker = await startWorker();

    const listed = await rowsOf(USER_A, database.id);
    assert.deepEqual(listed.rows.map((item) => item.id), [row.id]);
    const detail = await databaseOf(USER_A, database.id);
    assert.deepEqual(detail.filters, []);
    assert.deepEqual(detail.sorts, []);
    assertError(await send(USER_A, "/api/databases/legacy-db-columns"), 404, "NOT_FOUND");
    assertError(await send(USER_A, "/api/databases/legacy-db-columns/rows"), 404, "NOT_FOUND");
    const workspace = await send(USER_A, "/api/x-workbench-test-workspace");
    assert.equal(workspace.status, 200, workspace.text);
    assert.equal(body(workspace).databases.items.some((item) => item.id === "legacy-db-columns"), true);
    assert.equal(body(workspace).databases.items.some((item) => item.id === database.id), true);
  });

  test("没写过的复选框读成 false，文件删了以后名称变空但格子还在", async () => {
    const host = await createPage(USER_A, { title: "空格页" });
    const database = await createDatabase(USER_A, host.id, "page");
    const checkbox = await addProperty(USER_A, database.id, { name: "复选", type: "checkbox" });
    const file = await addProperty(USER_A, database.id, { name: "文件", type: "file" });
    const row = await addRow(USER_A, database.id, "缺省");
    const fileId = await uploadReady(USER_A, "待删.txt");
    const before = await rowsOf(USER_A, database.id);
    assert.equal(rowByTitle(before, "缺省").cells[checkbox.id], false);
    assert.equal(rowByTitle(before, "缺省").cells[file.id], null);
    await writeCell(USER_A, database.id, row.id, checkbox.id, true);
    await writeCell(USER_A, database.id, row.id, file.id, fileId);
    const filled = await rowsOf(USER_A, database.id);
    assert.equal(rowByTitle(filled, "缺省").cells[checkbox.id], true);
    assert.deepEqual(rowByTitle(filled, "缺省").cells[file.id], { fileId, name: "待删.txt" });
    const removed = await send(USER_A, `/api/files/${fileId}`, { method: "DELETE" });
    assertError(removed, 409, "CONFLICT");
    assert.deepEqual(rowByTitle(await rowsOf(USER_A, database.id), "缺省").cells[file.id], { fileId, name: "待删.txt" });
    queryLocalSql(persistDir, `DELETE FROM files WHERE id = ${quote(fileId)}`);
    const after = await rowsOf(USER_A, database.id);
    assert.deepEqual(rowByTitle(after, "缺省").cells[file.id], { fileId, name: null });
    assert.equal(rowByTitle(after, "缺省").cells[checkbox.id], true);
  });

  test("行列表的 pageSize 超过 50 被拒绝", async () => {
    const host = await createPage(USER_A, { title: "分页页" });
    const database = await createDatabase(USER_A, host.id, "inline");
    assertError(await send(USER_A, `/api/databases/${database.id}/rows?pageSize=51`), 400, "VALIDATION_ERROR");
    assertError(
      await send(USER_A, `/api/x-workbench-test-workspace?databaseId=${database.id}&pageSize=51`),
      400,
      "VALIDATION_ERROR",
    );
    const page = await rowsOf(USER_A, database.id, "?pageSize=1");
    assert.deepEqual(page.rows, []);
    assert.equal(page.nextCursor, null);
  });

  test("删掉多选里的一项会留下其余选项，并改这一行的编辑时间", async () => {
    const origin = Date.UTC(2026, 3, 2, 3, 4, 5);
    const later = origin + 60_000;
    const afterColumn = later + 60_000;
    const host = await createPage(USER_A, { title: "多选页" }, clock(origin));
    const database = await createDatabase(USER_A, host.id, "page");
    const multi = await addProperty(USER_A, database.id, {
      name: "多选",
      type: "multi_select",
      options: [{ name: "甲" }, { name: "乙" }, { name: "丙" }],
    });
    const edited = await addProperty(USER_A, database.id, { name: "编辑", type: "edited_time" });
    const text = await addProperty(USER_A, database.id, { name: "文本", type: "text" });
    const jia = optionId(multi, "甲");
    const yi = optionId(multi, "乙");
    const bing = optionId(multi, "丙");
    const both = await addRow(USER_A, database.id, "两项", clock(origin));
    const only = await addRow(USER_A, database.id, "只剩甲", clock(origin));
    const kept = await addRow(USER_A, database.id, "只有乙", clock(origin));
    await writeCell(USER_A, database.id, both.id, multi.id, [jia, yi], clock(origin));
    await writeCell(USER_A, database.id, only.id, multi.id, [jia], clock(origin));
    await writeCell(USER_A, database.id, kept.id, multi.id, [yi, bing], clock(origin));

    const patched = await send(USER_A, `/api/databases/${database.id}/properties/${multi.id}`, {
      method: "PATCH",
      headers: clock(later),
      body: JSON.stringify({
        options: [
          { id: yi, name: "乙" },
          { id: bing, name: "丙" },
        ],
      }),
    });
    assert.equal(patched.status, 200, patched.text);
    await restart();
    const listed = await rowsOf(USER_A, database.id);
    const bothRow = rowByTitle(listed, "两项");
    const onlyRow = rowByTitle(listed, "只剩甲");
    const keptRow = rowByTitle(listed, "只有乙");
    assert.deepEqual(bothRow.cells[multi.id], [yi]);
    assert.deepEqual(onlyRow.cells[multi.id], []);
    assert.deepEqual(keptRow.cells[multi.id], [yi, bing]);
    assert.equal(bothRow.createdAt, new Date(origin).toISOString());
    assert.equal(bothRow.updatedAt, new Date(later).toISOString());
    assert.equal(bothRow.cells[edited.id], bothRow.updatedAt);
    assert.equal(onlyRow.createdAt, new Date(origin).toISOString());
    assert.equal(onlyRow.updatedAt, new Date(later).toISOString());
    assert.equal(keptRow.createdAt, new Date(origin).toISOString());
    assert.equal(keptRow.updatedAt, new Date(origin).toISOString());
    assert.equal(keptRow.cells[edited.id], keptRow.updatedAt);

    const noted = await addRow(USER_A, database.id, "有文字", clock(origin));
    const quiet = await addRow(USER_A, database.id, "没文字", clock(origin));
    await writeCell(USER_A, database.id, noted.id, text.id, "留下", clock(origin));
    await writeCell(USER_A, database.id, noted.id, multi.id, [yi], clock(origin));
    const removed = await send(USER_A, `/api/databases/${database.id}/properties/${text.id}`, {
      method: "DELETE",
      headers: clock(afterColumn),
    });
    assert.deepEqual(body(removed), { id: text.id, deleted: true });
    const after = await rowsOf(USER_A, database.id);
    const notedRow = rowByTitle(after, "有文字");
    const quietRow = rowByTitle(after, "没文字");
    assert.equal(Object.hasOwn(notedRow.cells, text.id), false);
    assert.deepEqual(notedRow.cells[multi.id], [yi]);
    assert.equal(notedRow.createdAt, new Date(origin).toISOString());
    assert.equal(notedRow.updatedAt, new Date(afterColumn).toISOString());
    assert.equal(notedRow.cells[edited.id], notedRow.updatedAt);
    assert.equal(quietRow.updatedAt, new Date(origin).toISOString());
    assert.equal(quietRow.createdAt, new Date(origin).toISOString());
    assert.equal(rowByTitle(after, "两项").updatedAt, new Date(later).toISOString());
  });

  test("数据库行不能再当宿主页", async () => {
    const host = await createPage(USER_A, { title: "行的宿主" });
    const database = await createDatabase(USER_A, host.id, "page");
    const row = await addRow(USER_A, database.id, "不是页");
    assertError(await postDatabase(USER_A, row.id, "page"), 404, "NOT_FOUND");
    assertError(await postDatabase(USER_A, row.id, "inline"), 404, "NOT_FOUND");
    const still = await databaseOf(USER_A, database.id);
    assert.equal(still.id, database.id);
    assert.equal(still.pageId, host.id);
    const listed = await rowsOf(USER_A, database.id);
    assert.deepEqual(listed.rows.map((item) => item.id), [row.id]);
  });

  test("三层 OR 和 AND 只留下该留的行，第 4 层、空组和过大的配置是 400 且上一份还在", async () => {
    const host = await createPage(USER_A, { title: "嵌套筛选页" });
    const database = await createDatabase(USER_A, host.id, "page");
    const text = await addProperty(USER_A, database.id, { name: "颜色", type: "text" });
    const number = await addProperty(USER_A, database.id, { name: "数量", type: "number" });
    const status = await addProperty(USER_A, database.id, {
      name: "状态",
      type: "status",
      options: [
        { name: "未开始", group: "todo" },
        { name: "完成", group: "done" },
      ],
    });
    const multi = await addProperty(USER_A, database.id, {
      name: "多选",
      type: "multi_select",
      options: [{ name: "甲" }],
    });
    const created = await addProperty(USER_A, database.id, { name: "创建", type: "created_time" });
    const file = await addProperty(USER_A, database.id, { name: "文件", type: "file" });
    const date = await addProperty(USER_A, database.id, { name: "日期", type: "date" });
    const titles = [
      ["绿", 1],
      ["红", 10],
      ["红", 1],
      ["蓝", 10],
      ["红", -1],
    ];
    for (const [title, amount] of titles) {
      const row = await addRow(USER_A, database.id, title);
      await writeCell(USER_A, database.id, row.id, text.id, title);
      await writeCell(USER_A, database.id, row.id, number.id, amount);
    }
    const previous = {
      filters: [{ propertyId: text.id, operator: "equals", value: "蓝" }],
      sorts: [],
    };
    const savedPrevious = await send(USER_A, `/api/databases/${database.id}/view`, {
      method: "PUT",
      body: JSON.stringify(previous),
    });
    assert.equal(savedPrevious.status, 200, savedPrevious.text);
    assert.deepEqual(body(savedPrevious), previous);

    const condition = { propertyId: text.id, operator: "equals", value: "绿" };
    const rejected = [
      {
        filters: [],
        sorts: [],
        filter: { op: "and", items: [{ op: "or", items: [{ op: "and", items: [{ op: "or", items: [condition] }] }] }] },
      },
      { filters: [], sorts: [], filter: { op: "and", items: [] } },
      { filters: [], sorts: [], filter: { op: "or", items: Array.from({ length: 30 }, () => condition) } },
      {
        filters: Array.from({ length: 6 }, () => ({ propertyId: text.id, operator: "equals", value: "大".repeat(2000) })),
        sorts: [],
      },
      { filters: [], sorts: [], type: "timeline" },
      { filters: [], sorts: [], groupPropertyId: text.id },
      { filters: [], sorts: [], groupPropertyId: multi.id },
      { filters: [], sorts: [], datePropertyId: created.id },
      { filters: [], sorts: [], coverPropertyId: text.id },
      { filters: [], sorts: [], groupPropertyId: "not-in-this-database" },
    ];
    for (const config of rejected) {
      const failed = await send(USER_A, `/api/databases/${database.id}/view`, {
        method: "PUT",
        body: JSON.stringify(config),
      });
      assertError(failed, 400, "VALIDATION_ERROR");
      const detail = await databaseOf(USER_A, database.id);
      assert.deepEqual(detail.filters, previous.filters);
      assert.deepEqual(detail.sorts, previous.sorts);
      assert.equal(detail.type, "table");
      assert.equal(detail.filter, null);
      const listed = await rowsOf(USER_A, database.id);
      assert.deepEqual(listed.rows.map((row) => row.title), ["蓝"]);
    }

    const filter = {
      op: "or",
      items: [
        condition,
        {
          op: "and",
          items: [
            { propertyId: text.id, operator: "equals", value: "红" },
            {
              op: "or",
              items: [
                { propertyId: number.id, operator: "gt", value: 5 },
                { propertyId: number.id, operator: "lt", value: 0 },
              ],
            },
          ],
        },
      ],
    };
    const next = {
      filters: previous.filters,
      sorts: [{ propertyId: number.id, direction: "asc" }],
      type: "board",
      groupPropertyId: status.id,
      coverPropertyId: file.id,
      datePropertyId: date.id,
      filter,
    };
    const saved = await send(USER_A, `/api/databases/${database.id}/view`, {
      method: "PUT",
      body: JSON.stringify(next),
    });
    assert.equal(saved.status, 200, saved.text);
    assert.deepEqual(body(saved), next);
    const open = await rowsOf(USER_A, database.id);
    assert.deepEqual(open.rows.map((row) => row.title), ["红", "绿", "红"]);
    assert.deepEqual(open.rows.map((row) => row.cells[number.id]), [-1, 1, 10]);
    const cockpit = await workspaceRows(USER_A, database.id);
    assert.deepEqual(cockpit, open);
    assert.equal(JSON.stringify(cockpit).includes("蓝"), false);

    await restart();
    const detail = await databaseOf(USER_A, database.id);
    assert.equal(detail.type, "board");
    assert.equal(detail.groupPropertyId, status.id);
    assert.equal(detail.coverPropertyId, file.id);
    assert.equal(detail.datePropertyId, date.id);
    assert.deepEqual(detail.filter, filter);
    assert.deepEqual(detail.filters, previous.filters);
    assert.deepEqual((await rowsOf(USER_A, database.id)).rows.map((row) => row.title), ["红", "绿", "红"]);

    const removed = await send(USER_A, `/api/databases/${database.id}/properties/${text.id}`, { method: "DELETE" });
    assert.deepEqual(body(removed), { id: text.id, deleted: true });
    const cleared = await databaseOf(USER_A, database.id);
    assert.equal(cleared.type, "board");
    assert.equal(cleared.groupPropertyId, status.id);
    assert.deepEqual(cleared.filters, []);
    assert.deepEqual(cleared.sorts, next.sorts);
    assert.deepEqual(cleared.filter, {
      op: "or",
      items: [
        {
          op: "and",
          items: [
            {
              op: "or",
              items: [
                { propertyId: number.id, operator: "gt", value: 5 },
                { propertyId: number.id, operator: "lt", value: 0 },
              ],
            },
          ],
        },
      ],
    });
    const withoutGroup = await send(USER_A, `/api/databases/${database.id}/properties/${status.id}`, { method: "DELETE" });
    assert.deepEqual(body(withoutGroup), { id: status.id, deleted: true });
    const afterGroup = await databaseOf(USER_A, database.id);
    assert.equal(afterGroup.type, "board");
    assert.equal(afterGroup.groupPropertyId, null);
    assert.equal(afterGroup.coverPropertyId, file.id);
    assert.equal(afterGroup.datePropertyId, date.id);
  });

  test("没有排序时按创建先后返回 8 行，有排序时平局仍是较小的行 id 在前", async () => {
    let database;
    let number;
    let created = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const host = await createPage(USER_A, { title: `默认顺序页${attempt}` });
      database = await createDatabase(USER_A, host.id, "page");
      number = await addProperty(USER_A, database.id, { name: "数量", type: "number" });
      created = [];
      for (let index = 0; index < 8; index += 1) {
        created.push(await addRow(USER_A, database.id, `行${index}`));
      }
      const ids = created.map((row) => row.id);
      const lex = [...ids].sort();
      if (ids.some((id, index) => id !== lex[index])) {
        break;
      }
    }
    for (const row of created) {
      await writeCell(USER_A, database.id, row.id, number.id, 1);
    }
    const listed = await rowsOf(USER_A, database.id);
    const ids = created.map((row) => row.id);
    assert.deepEqual(listed.rows.map((row) => row.id), ids);
    assert.deepEqual(listed.rows.map((row) => row.title), ids.map((_, index) => `行${index}`));
    assert.equal(ids.some((id, index) => id !== [...ids].sort()[index]), true);
    const unfiltered = await rowsOf(USER_A, database.id, "?unfiltered=1");
    assert.deepEqual(unfiltered.rows.map((row) => row.id), ids);

    const sorted = await send(USER_A, `/api/databases/${database.id}/view`, {
      method: "PUT",
      body: JSON.stringify({ filters: [], sorts: [{ propertyId: number.id, direction: "asc" }] }),
    });
    assert.equal(sorted.status, 200, sorted.text);
    const tied = await rowsOf(USER_A, database.id);
    const expected = [...created].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    assert.deepEqual(tied.rows.map((row) => row.id), expected.map((row) => row.id));
  });

  test("别人读写带类型和嵌套筛选的视图是 404，甲的配置和行标题还在", async () => {
    const host = await createPage(USER_A, { title: "视图隔离页" });
    const database = await createDatabase(USER_A, host.id, "page");
    const text = await addProperty(USER_A, database.id, { name: "颜色", type: "text" });
    const status = await addProperty(USER_A, database.id, {
      name: "状态",
      type: "status",
      options: [{ name: "未开始", group: "todo" }],
    });
    const secret = await addRow(USER_A, database.id, "甲的视图标题");
    await writeCell(USER_A, database.id, secret.id, text.id, "甲的视图标题");
    const filter = { op: "and", items: [{ propertyId: text.id, operator: "equals", value: "甲的视图标题" }] };
    const config = { filters: [], sorts: [], type: "board", groupPropertyId: status.id, filter };
    const saved = await send(USER_A, `/api/databases/${database.id}/view`, {
      method: "PUT",
      body: JSON.stringify(config),
    });
    assert.equal(saved.status, 200, saved.text);
    const read = await send(USER_B, `/api/databases/${database.id}`);
    assertError(read, 404, "NOT_FOUND");
    assert.equal(read.text.includes("甲的视图标题"), false);
    const write = await send(USER_B, `/api/databases/${database.id}/view`, {
      method: "PUT",
      body: JSON.stringify({ filters: [], sorts: [], type: "calendar", filter }),
    });
    assertError(write, 404, "NOT_FOUND");
    assert.equal(write.text.includes("甲的视图标题"), false);
    const detail = await databaseOf(USER_A, database.id);
    assert.equal(detail.type, "board");
    assert.deepEqual(detail.filter, filter);
    assert.equal(detail.groupPropertyId, status.id);
    const listed = await rowsOf(USER_A, database.id);
    assert.equal(listed.rows[0].title, "甲的视图标题");
  });

  test("同一个幂等键并发两次只有一行，换标题是 400，不带头仍是两行，删掉后同一个键是新行", async () => {
    const host = await createPage(USER_A, { title: "幂等页" });
    const database = await createDatabase(USER_A, host.id, "page");
    const headers = { "Idempotency-Key": "same-row-key" };
    const [first, second] = await Promise.all([
      send(USER_A, `/api/databases/${database.id}/rows`, {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "同一行" }),
      }),
      send(USER_A, `/api/databases/${database.id}/rows`, {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "同一行" }),
      }),
    ]);
    assert.equal(first.status, 201, first.text);
    assert.equal(second.status, 201, second.text);
    assert.equal(body(first).id, body(second).id);
    const once = await rowsOf(USER_A, database.id);
    assert.deepEqual(once.rows.map((row) => row.id), [body(first).id]);
    assert.equal(once.rows[0].title, "同一行");

    const changed = await send(USER_A, `/api/databases/${database.id}/rows`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "另一个标题" }),
    });
    assertError(changed, 400, "VALIDATION_ERROR");
    assert.equal(changed.text.includes("另一个标题"), false);
    const kept = await rowsOf(USER_A, database.id);
    assert.equal(kept.rows.length, 1);
    assert.equal(kept.rows[0].id, body(first).id);
    assert.equal(kept.rows[0].title, "同一行");

    const badKey = await send(USER_A, `/api/databases/${database.id}/rows`, {
      method: "POST",
      headers: { "Idempotency-Key": "bad key" },
      body: JSON.stringify({ title: "不该出现" }),
    });
    assertError(badKey, 400, "VALIDATION_ERROR");
    assert.equal((await rowsOf(USER_A, database.id)).rows.length, 1);

    const secondRow = await addRow(USER_A, database.id, "第二行");
    const thirdRow = await addRow(USER_A, database.id, "第三行");
    const many = await rowsOf(USER_A, database.id);
    assert.deepEqual(many.rows.map((row) => row.title), ["同一行", "第二行", "第三行"]);
    assert.notEqual(secondRow.id, thirdRow.id);
    const [parallelA, parallelB] = await Promise.all([
      send(USER_A, `/api/databases/${database.id}/rows`, {
        method: "POST",
        body: JSON.stringify({ title: "并行甲" }),
      }),
      send(USER_A, `/api/databases/${database.id}/rows`, {
        method: "POST",
        body: JSON.stringify({ title: "并行乙" }),
      }),
    ]);
    assert.equal(parallelA.status, 201, parallelA.text);
    assert.equal(parallelB.status, 201, parallelB.text);
    assert.notEqual(body(parallelA).id, body(parallelB).id);
    const paralleled = await rowsOf(USER_A, database.id);
    assert.equal(paralleled.rows.some((row) => row.id === body(parallelA).id && row.title === "并行甲"), true);
    assert.equal(paralleled.rows.some((row) => row.id === body(parallelB).id && row.title === "并行乙"), true);

    const removed = await send(USER_A, `/api/databases/${database.id}/rows/${body(first).id}`, { method: "DELETE" });
    assert.equal(removed.status, 200, removed.text);
    const reborn = await send(USER_A, `/api/databases/${database.id}/rows`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "同一行" }),
    });
    assert.equal(reborn.status, 201, reborn.text);
    assert.notEqual(body(reborn).id, body(first).id);
    const afterTrash = await rowsOf(USER_A, database.id);
    assert.equal(afterTrash.rows.some((row) => row.id === body(first).id), false);
    assert.equal(afterTrash.rows.some((row) => row.id === body(reborn).id), true);
    assert.equal(afterTrash.rows.find((row) => row.id === body(reborn).id).title, "同一行");

    const restored = await send(USER_A, `/api/trash/${body(first).id}/restore`, { method: "POST" });
    assert.equal(restored.status, 200, restored.text);
    const both = await rowsOf(USER_A, database.id);
    assert.equal(both.rows.some((row) => row.id === body(first).id && row.title === "同一行"), true);
    assert.equal(both.rows.some((row) => row.id === body(reborn).id && row.title === "同一行"), true);
  });

  test("双向关联去掉一端，另一端一起清空，再提交同一份列表不会重复", async () => {
    const hostA = await createPage(USER_A, { title: "关联甲" });
    const hostB = await createPage(USER_A, { title: "关联乙" });
    const left = await createDatabase(USER_A, hostA.id, "page");
    const right = await createDatabase(USER_A, hostB.id, "page");
    const link = await addProperty(USER_A, left.id, {
      name: "对方",
      type: "relation",
      relation: { targetDatabaseId: right.id, twoWay: true },
    });
    assert.equal(link.relation.twoWay, true);
    const mirror = (await databaseOf(USER_A, right.id)).properties.find((item) => item.id === link.relation.reversePropertyId);
    assert.ok(mirror);
    assert.equal(mirror.relation.reversePropertyId, link.id);
    const rowA = await addRow(USER_A, left.id, "甲");
    const rowB = await addRow(USER_A, right.id, "乙");
    await writeCell(USER_A, left.id, rowA.id, link.id, [rowB.id, rowB.id]);
    assert.deepEqual(rowByTitle(await rowsOf(USER_A, left.id), "甲").cells[link.id], [{ pageId: rowB.id, title: "乙" }]);
    assert.deepEqual(rowByTitle(await rowsOf(USER_A, right.id), "乙").cells[mirror.id], [{ pageId: rowA.id, title: "甲" }]);
    await writeCell(USER_A, right.id, rowB.id, mirror.id, []);
    assert.deepEqual(rowByTitle(await rowsOf(USER_A, left.id), "甲").cells[link.id], []);
    assert.deepEqual(rowByTitle(await rowsOf(USER_A, right.id), "乙").cells[mirror.id], []);
    await writeCell(USER_A, left.id, rowA.id, link.id, [rowB.id]);
    await writeCell(USER_A, left.id, rowA.id, link.id, [rowB.id]);
    assert.deepEqual(rowByTitle(await rowsOf(USER_A, left.id), "甲").cells[link.id], [{ pageId: rowB.id, title: "乙" }]);
    assert.deepEqual(rowByTitle(await rowsOf(USER_A, right.id), "乙").cells[mirror.id], [{ pageId: rowA.id, title: "甲" }]);
    const titled = await addProperty(USER_A, left.id, {
      name: "标题",
      type: "formula",
      formula: { source: 'prop("对方")' },
    });
    assert.equal(rowByTitle(await rowsOf(USER_A, left.id), "甲").cells[titled.id], "乙");
  });

  test("单向关联不给对方库加列", async () => {
    const hostA = await createPage(USER_A, { title: "单向甲" });
    const hostB = await createPage(USER_A, { title: "单向乙" });
    const left = await createDatabase(USER_A, hostA.id, "page");
    const right = await createDatabase(USER_A, hostB.id, "page");
    const before = (await databaseOf(USER_A, right.id)).properties.length;
    const link = await addProperty(USER_A, left.id, {
      name: "对方",
      type: "relation",
      relation: { targetDatabaseId: right.id, twoWay: false },
    });
    assert.equal(link.relation.twoWay, false);
    assert.equal(link.relation.reversePropertyId, null);
    assert.equal((await databaseOf(USER_A, right.id)).properties.length, before);
  });

  test("同一张库的双向关联只多出一列", async () => {
    const host = await createPage(USER_A, { title: "自关联" });
    const database = await createDatabase(USER_A, host.id, "page");
    const before = (await databaseOf(USER_A, database.id)).properties.length;
    const link = await addProperty(USER_A, database.id, {
      name: "自己",
      type: "relation",
      relation: { targetDatabaseId: database.id, twoWay: true },
    });
    assert.equal(link.relation.reversePropertyId, link.id);
    const after = (await databaseOf(USER_A, database.id)).properties;
    assert.equal(after.length, before + 1);
    assert.equal(after.filter((item) => item.type === "relation").length, 1);
  });

  test("对方库已经有 40 列时双向关联两边都不新增", async () => {
    const hostA = await createPage(USER_A, { title: "满列甲" });
    const hostB = await createPage(USER_A, { title: "满列乙" });
    const left = await createDatabase(USER_A, hostA.id, "page");
    const right = await createDatabase(USER_A, hostB.id, "page");
    for (let index = 0; index < 40; index += 1) {
      await addProperty(USER_A, right.id, { name: `列${index}`, type: "text" });
    }
    const denied = await send(USER_A, `/api/databases/${left.id}/properties`, {
      method: "POST",
      body: JSON.stringify({
        name: "对方",
        type: "relation",
        relation: { targetDatabaseId: right.id, twoWay: true },
      }),
    });
    assertError(denied, 400, "VALIDATION_ERROR", "Property limit reached");
    assert.equal((await databaseOf(USER_A, left.id)).properties.length, 0);
    assert.equal((await databaseOf(USER_A, right.id)).properties.length, 40);
  });

  test("别人的库不能读、不能加列、不能写关联", async () => {
    const host = await createPage(USER_A, { title: "机密库标题" });
    const database = await createDatabase(USER_A, host.id, "page");
    const row = await addRow(USER_A, database.id, "机密行");
    const link = await addProperty(USER_A, database.id, {
      name: "自己",
      type: "relation",
      relation: { targetDatabaseId: database.id, twoWay: false },
    });
    const read = await send(USER_B, `/api/databases/${database.id}`);
    assertError(read, 404, "NOT_FOUND");
    assert.equal(read.text.includes("机密库标题"), false);
    assert.equal(read.text.includes("机密行"), false);
    const added = await send(USER_B, `/api/databases/${database.id}/properties`, {
      method: "POST",
      body: JSON.stringify({ name: "偷看", type: "text" }),
    });
    assertError(added, 404, "NOT_FOUND");
    assert.equal(added.text.includes("机密库标题"), false);
    const written = await send(USER_B, `/api/databases/${database.id}/rows/${row.id}/cells`, {
      method: "PUT",
      body: JSON.stringify({ propertyId: link.id, value: [] }),
    });
    assertError(written, 404, "NOT_FOUND");
    assert.equal(written.text.includes("机密库标题"), false);
    assert.equal(written.text.includes("机密行"), false);
  });

  test("写入不属于目标库的页会被拒绝，原来的关联还在", async () => {
    const hostA = await createPage(USER_A, { title: "目标甲" });
    const hostB = await createPage(USER_A, { title: "目标乙" });
    const left = await createDatabase(USER_A, hostA.id, "page");
    const right = await createDatabase(USER_A, hostB.id, "page");
    const link = await addProperty(USER_A, left.id, {
      name: "对方",
      type: "relation",
      relation: { targetDatabaseId: right.id, twoWay: false },
    });
    const rowA = await addRow(USER_A, left.id, "甲");
    const rowB = await addRow(USER_A, right.id, "乙");
    await writeCell(USER_A, left.id, rowA.id, link.id, [rowB.id]);
    const stranger = await createPage(USER_B, { title: "乙的页" });
    const denied = await putCell(USER_A, left.id, rowA.id, link.id, [stranger.id]);
    assertError(denied, 400, "VALIDATION_ERROR", "Invalid property value");
    assert.equal(denied.text.includes("乙的页"), false);
    assert.deepEqual(rowByTitle(await rowsOf(USER_A, left.id), "甲").cells[link.id], [{ pageId: rowB.id, title: "乙" }]);
  });

  test("关联进垃圾箱后隐藏，恢复后标题还在，彻底删除后仍是 200", async () => {
    const hostA = await createPage(USER_A, { title: "垃圾甲" });
    const hostB = await createPage(USER_A, { title: "垃圾乙" });
    const left = await createDatabase(USER_A, hostA.id, "page");
    const right = await createDatabase(USER_A, hostB.id, "page");
    const link = await addProperty(USER_A, left.id, {
      name: "对方",
      type: "relation",
      relation: { targetDatabaseId: right.id, twoWay: true },
    });
    const mirrorId = link.relation.reversePropertyId;
    const rowA = await addRow(USER_A, left.id, "甲");
    const rowB = await addRow(USER_A, right.id, "乙");
    await writeCell(USER_A, left.id, rowA.id, link.id, [rowB.id]);
    const trashed = await send(USER_A, `/api/databases/${right.id}/rows/${rowB.id}`, { method: "DELETE" });
    assert.equal(trashed.status, 200, trashed.text);
    assert.deepEqual(rowByTitle(await rowsOf(USER_A, left.id), "甲").cells[link.id], []);
    assert.equal((await rowsOf(USER_A, right.id)).rows.some((item) => item.id === rowB.id), false);
    const restored = await send(USER_A, `/api/trash/${rowB.id}/restore`, { method: "POST" });
    assert.equal(restored.status, 200, restored.text);
    assert.deepEqual(rowByTitle(await rowsOf(USER_A, left.id), "甲").cells[link.id], [{ pageId: rowB.id, title: "乙" }]);
    assert.deepEqual(rowByTitle(await rowsOf(USER_A, right.id), "乙").cells[mirrorId], [{ pageId: rowA.id, title: "甲" }]);
    const trashedAgain = await send(USER_A, `/api/databases/${right.id}/rows/${rowB.id}`, { method: "DELETE" });
    assert.equal(trashedAgain.status, 200, trashedAgain.text);
    const purged = await send(USER_A, `/api/trash/${rowB.id}`, { method: "DELETE" });
    assert.equal(purged.status, 200, purged.text);
    const after = await rowsOf(USER_A, left.id);
    assert.equal(after.rows.some((item) => item.id === rowA.id), true);
    assert.deepEqual(rowByTitle(after, "甲").cells[link.id], []);
  });

  test("汇总的 count、sum、average、min、max、percent 按手算结果", async () => {
    const taskHost = await createPage(USER_A, { title: "任务页" });
    const boardHost = await createPage(USER_A, { title: "看板页" });
    const tasks = await createDatabase(USER_A, taskHost.id, "page");
    const board = await createDatabase(USER_A, boardHost.id, "page");
    const score = await addProperty(USER_A, tasks.id, { name: "分", type: "number" });
    const done = await addProperty(USER_A, tasks.id, { name: "完成", type: "checkbox" });
    const day = await addProperty(USER_A, tasks.id, { name: "日", type: "date" });
    const broken = await addProperty(USER_A, tasks.id, { name: "坏", type: "formula", formula: { source: "1 / 0" } });
    const link = await addProperty(USER_A, board.id, {
      name: "任务",
      type: "relation",
      relation: { targetDatabaseId: tasks.id, twoWay: false },
    });
    async function rollup(name, fn, targetPropertyId) {
      return addProperty(USER_A, board.id, {
        name,
        type: "rollup",
        rollup: { relationPropertyId: link.id, targetPropertyId, fn },
      });
    }
    const count = await rollup("个数", "count", null);
    const sum = await rollup("总和", "sum", score.id);
    const average = await rollup("平均", "average", score.id);
    const minNumber = await rollup("最小分", "min", score.id);
    const maxNumber = await rollup("最大分", "max", score.id);
    const minDay = await rollup("最早", "min", day.id);
    const maxDay = await rollup("最晚", "max", day.id);
    const percent = await rollup("完成率", "percent", done.id);
    const summedError = await rollup("坏总和", "sum", broken.id);
    const rowA = await addRow(USER_A, tasks.id, "甲");
    const rowB = await addRow(USER_A, tasks.id, "乙");
    const rowC = await addRow(USER_A, tasks.id, "丙");
    await writeCell(USER_A, tasks.id, rowA.id, score.id, 10);
    await writeCell(USER_A, tasks.id, rowA.id, done.id, true);
    await writeCell(USER_A, tasks.id, rowA.id, day.id, "2026-03-04");
    await writeCell(USER_A, tasks.id, rowB.id, score.id, 20);
    await writeCell(USER_A, tasks.id, rowB.id, done.id, false);
    await writeCell(USER_A, tasks.id, rowB.id, day.id, "2026-01-02");
    await writeCell(USER_A, tasks.id, rowC.id, done.id, true);
    const full = await addRow(USER_A, board.id, "全");
    const empty = await addRow(USER_A, board.id, "空");
    await writeCell(USER_A, board.id, full.id, link.id, [rowA.id, rowB.id, rowC.id]);
    const listed = await rowsOf(USER_A, board.id);
    const filled = rowByTitle(listed, "全").cells;
    const blank = rowByTitle(listed, "空").cells;
    assert.equal(filled[count.id], 3);
    assert.equal(filled[sum.id], 30);
    assert.equal(filled[average.id], 15);
    assert.equal(filled[minNumber.id], 10);
    assert.equal(filled[maxNumber.id], 20);
    assert.equal(filled[minDay.id], "2026-01-02");
    assert.equal(filled[maxDay.id], "2026-03-04");
    assert.equal(filled[percent.id], 67);
    assert.deepEqual(filled[summedError.id], { error: "divide" });
    assert.equal(blank[count.id], 0);
    assert.equal(blank[sum.id], 0);
    assert.equal(blank[average.id], null);
    assert.equal(blank[minNumber.id], null);
    assert.equal(blank[maxNumber.id], null);
    assert.equal(blank[percent.id], null);
    const config = { filters: [{ propertyId: count.id, operator: "eq", value: 3 }], sorts: [] };
    const saved = await send(USER_A, `/api/databases/${board.id}/view`, {
      method: "PUT",
      body: JSON.stringify(config),
    });
    assert.equal(saved.status, 200, saved.text);
    assert.deepEqual(body(saved), config);
    assert.deepEqual((await rowsOf(USER_A, board.id)).rows.map((row) => row.title), ["全"]);
  });

  test("文本列不能带着公式，一次也不能带两份配置", async () => {
    const host = await createPage(USER_A, { title: "配置页" });
    const database = await createDatabase(USER_A, host.id, "page");
    const text = await send(USER_A, `/api/databases/${database.id}/properties`, {
      method: "POST",
      body: JSON.stringify({ name: "文本", type: "text", formula: { source: "1" } }),
    });
    assertError(text, 400, "VALIDATION_ERROR", "Invalid property");
    const both = await send(USER_A, `/api/databases/${database.id}/properties`, {
      method: "POST",
      body: JSON.stringify({
        name: "双",
        type: "formula",
        formula: { source: "1" },
        rollup: {},
      }),
    });
    assertError(both, 400, "VALIDATION_ERROR", "Invalid property");
    assert.equal((await databaseOf(USER_A, database.id)).properties.length, 0);
  });

  test("可见库列表带宿主标题，宿主进垃圾箱后不再出现", async () => {
    const host = await createPage(USER_A, { title: "可见宿主标题" });
    const database = await createDatabase(USER_A, host.id, "page");
    async function listed() {
      const found = [];
      let cursor = null;
      for (;;) {
        const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
        const result = await send(USER_A, `/api/databases${query}`);
        assert.equal(result.status, 200, result.text);
        const page = body(result);
        found.push(...page.databases);
        if (!page.nextCursor) {
          return found;
        }
        cursor = page.nextCursor;
      }
    }
    const visible = (await listed()).find((item) => item.id === database.id);
    assert.ok(visible);
    assert.equal(visible.pageId, host.id);
    assert.equal(visible.title, "可见宿主标题");
    const trashed = await send(USER_A, `/api/pages/${host.id}`, { method: "DELETE" });
    assert.equal(trashed.status, 200, trashed.text);
    assert.equal((await listed()).some((item) => item.id === database.id), false);
  });

  test("公式和关联可以筛选，分组不能指到公式", async () => {
    const hostA = await createPage(USER_A, { title: "筛选甲" });
    const hostB = await createPage(USER_A, { title: "筛选乙" });
    const left = await createDatabase(USER_A, hostA.id, "page");
    const right = await createDatabase(USER_A, hostB.id, "page");
    const number = await addProperty(USER_A, left.id, { name: "数字", type: "number" });
    const link = await addProperty(USER_A, left.id, {
      name: "对方",
      type: "relation",
      relation: { targetDatabaseId: right.id, twoWay: false },
    });
    const computed = await addProperty(USER_A, left.id, {
      name: "公式",
      type: "formula",
      formula: { source: 'prop("数字")' },
    });
    const quotient = await addProperty(USER_A, left.id, {
      name: "商",
      type: "formula",
      formula: { source: '1 / prop("数字")' },
    });
    const target = await addRow(USER_A, right.id, "目标");
    const four = await addRow(USER_A, left.id, "四");
    const zero = await addRow(USER_A, left.id, "零");
    await addRow(USER_A, left.id, "空");
    await writeCell(USER_A, left.id, four.id, number.id, 4);
    await writeCell(USER_A, left.id, zero.id, number.id, 0);
    await writeCell(USER_A, left.id, four.id, link.id, [target.id]);
    const matched = { filters: [{ propertyId: computed.id, operator: "eq", value: 4 }], sorts: [] };
    const saved = await send(USER_A, `/api/databases/${left.id}/view`, {
      method: "PUT",
      body: JSON.stringify(matched),
    });
    assert.equal(saved.status, 200, saved.text);
    assert.deepEqual(body(saved), matched);
    assert.deepEqual((await rowsOf(USER_A, left.id)).rows.map((row) => row.title), ["四"]);
    const mismatch = { filters: [{ propertyId: computed.id, operator: "equals", value: "x" }], sorts: [] };
    const mismatched = await send(USER_A, `/api/databases/${left.id}/view`, {
      method: "PUT",
      body: JSON.stringify(mismatch),
    });
    assert.equal(mismatched.status, 200, mismatched.text);
    assert.deepEqual((await rowsOf(USER_A, left.id)).rows, []);
    const emptyRelation = { filters: [{ propertyId: link.id, operator: "is_empty" }], sorts: [] };
    const emptied = await send(USER_A, `/api/databases/${left.id}/view`, {
      method: "PUT",
      body: JSON.stringify(emptyRelation),
    });
    assert.equal(emptied.status, 200, emptied.text);
    assert.deepEqual((await rowsOf(USER_A, left.id)).rows.map((row) => row.title), ["零", "空"]);
    const badOperator = await send(USER_A, `/api/databases/${left.id}/view`, {
      method: "PUT",
      body: JSON.stringify({ filters: [{ propertyId: link.id, operator: "eq", value: 1 }], sorts: [] }),
    });
    assertError(badOperator, 400, "VALIDATION_ERROR", "Invalid view");
    const grouped = await send(USER_A, `/api/databases/${left.id}/view`, {
      method: "PUT",
      body: JSON.stringify({ filters: [], sorts: [], groupPropertyId: computed.id }),
    });
    assertError(grouped, 400, "VALIDATION_ERROR", "Invalid view");
    const ascending = { filters: [], sorts: [{ propertyId: quotient.id, direction: "asc" }] };
    const sorted = await send(USER_A, `/api/databases/${left.id}/view`, {
      method: "PUT",
      body: JSON.stringify(ascending),
    });
    assert.equal(sorted.status, 200, sorted.text);
    assert.deepEqual(body(sorted), ascending);
    assert.equal((await rowsOf(USER_A, left.id)).rows[0].title, "四");
    const descending = { filters: [], sorts: [{ propertyId: quotient.id, direction: "desc" }] };
    const reversed = await send(USER_A, `/api/databases/${left.id}/view`, {
      method: "PUT",
      body: JSON.stringify(descending),
    });
    assert.equal(reversed.status, 200, reversed.text);
    assert.equal((await rowsOf(USER_A, left.id)).rows[0].title, "四");
  });

  test("单向关联改成双向后对方行能看到旧链接，重复提交不增多，改回单向不删", async () => {
    const hostA = await createPage(USER_A, { title: "回填甲标题" });
    const hostB = await createPage(USER_A, { title: "回填乙标题" });
    const hostC = await createPage(USER_B, { title: "别人的库标题" });
    const left = await createDatabase(USER_A, hostA.id, "page");
    const right = await createDatabase(USER_A, hostB.id, "page");
    const outsider = await createDatabase(USER_B, hostC.id, "page");
    const outsiderRow = await addRow(USER_B, outsider.id, "别人的行");
    const link = await addProperty(USER_A, left.id, {
      name: "对方",
      type: "relation",
      relation: { targetDatabaseId: right.id, twoWay: false },
    });
    const rowA = await addRow(USER_A, left.id, "甲");
    const rowD = await addRow(USER_A, left.id, "丁");
    const rowB = await addRow(USER_A, right.id, "乙");
    const rowC = await addRow(USER_A, right.id, "丙");
    await writeCell(USER_A, left.id, rowA.id, link.id, [rowB.id, rowC.id]);
    await writeCell(USER_A, left.id, rowD.id, link.id, [rowB.id]);
    const denied = await patchProperty(USER_B, left.id, link.id, { relation: { twoWay: true } });
    assertError(denied, 404, "NOT_FOUND");
    assert.equal(denied.text.includes("回填甲标题"), false);
    assert.equal(denied.text.includes("回填乙标题"), false);
    assert.equal((await databaseOf(USER_B, outsider.id)).properties.length, 0);
    assert.equal((await rowsOf(USER_B, outsider.id)).rows.some((item) => item.id === outsiderRow.id && item.title === "别人的行"), true);

    const opened = await patchProperty(USER_A, left.id, link.id, { relation: { twoWay: true } });
    assert.equal(opened.status, 200, opened.text);
    const mirrorId = body(opened).relation.reversePropertyId;
    assert.equal(body(opened).relation.twoWay, true);
    const mirror = (await databaseOf(USER_A, right.id)).properties.find((item) => item.id === mirrorId);
    assert.ok(mirror);
    assert.equal(mirror.relation.reversePropertyId, link.id);
    assert.equal(mirror.relation.targetDatabaseId, left.id);
    const firstRight = await rowsOf(USER_A, right.id);
    sameLinks(rowByTitle(firstRight, "乙").cells[mirrorId], [
      { pageId: rowA.id, title: "甲" },
      { pageId: rowD.id, title: "丁" },
    ]);
    sameLinks(rowByTitle(firstRight, "丙").cells[mirrorId], [{ pageId: rowA.id, title: "甲" }]);
    const firstLeft = await rowsOf(USER_A, left.id);
    sameLinks(rowByTitle(firstLeft, "甲").cells[link.id], [
      { pageId: rowB.id, title: "乙" },
      { pageId: rowC.id, title: "丙" },
    ]);
    sameLinks(rowByTitle(firstLeft, "丁").cells[link.id], [{ pageId: rowB.id, title: "乙" }]);

    const repeated = await patchProperty(USER_A, left.id, link.id, { relation: { twoWay: true } });
    assert.equal(repeated.status, 200, repeated.text);
    assert.equal(body(repeated).relation.reversePropertyId, mirrorId);
    const againRight = await rowsOf(USER_A, right.id);
    sameLinks(rowByTitle(againRight, "乙").cells[mirrorId], [
      { pageId: rowA.id, title: "甲" },
      { pageId: rowD.id, title: "丁" },
    ]);
    sameLinks(rowByTitle(againRight, "丙").cells[mirrorId], [{ pageId: rowA.id, title: "甲" }]);
    assert.equal((await databaseOf(USER_A, right.id)).properties.length, 1);

    const closed = await patchProperty(USER_A, left.id, link.id, { relation: { twoWay: false } });
    assert.equal(closed.status, 200, closed.text);
    assert.equal(body(closed).relation.twoWay, false);
    assert.equal(body(closed).relation.reversePropertyId, null);
    const closedAgain = await patchProperty(USER_A, left.id, link.id, { relation: { twoWay: false } });
    assert.equal(closedAgain.status, 200, closedAgain.text);
    const keptMirror = (await databaseOf(USER_A, right.id)).properties.find((item) => item.id === mirrorId);
    assert.equal(keptMirror.relation.twoWay, false);
    assert.equal(keptMirror.relation.reversePropertyId, null);
    const keptRight = await rowsOf(USER_A, right.id);
    sameLinks(rowByTitle(keptRight, "乙").cells[mirrorId], [
      { pageId: rowA.id, title: "甲" },
      { pageId: rowD.id, title: "丁" },
    ]);
    sameLinks(rowByTitle(keptRight, "丙").cells[mirrorId], [{ pageId: rowA.id, title: "甲" }]);
    const keptLeft = await rowsOf(USER_A, left.id);
    sameLinks(rowByTitle(keptLeft, "甲").cells[link.id], [
      { pageId: rowB.id, title: "乙" },
      { pageId: rowC.id, title: "丙" },
    ]);
    sameLinks(rowByTitle(keptLeft, "丁").cells[link.id], [{ pageId: rowB.id, title: "乙" }]);

    const reopened = await patchProperty(USER_A, left.id, link.id, { relation: { twoWay: true } });
    assert.equal(reopened.status, 200, reopened.text);
    const freshId = body(reopened).relation.reversePropertyId;
    assert.notEqual(freshId, mirrorId);
    const reopenedRight = await rowsOf(USER_A, right.id);
    sameLinks(rowByTitle(reopenedRight, "乙").cells[freshId], [
      { pageId: rowA.id, title: "甲" },
      { pageId: rowD.id, title: "丁" },
    ]);
    sameLinks(rowByTitle(reopenedRight, "乙").cells[mirrorId], [
      { pageId: rowA.id, title: "甲" },
      { pageId: rowD.id, title: "丁" },
    ]);
    sameLinks(rowByTitle(reopenedRight, "丙").cells[freshId], [{ pageId: rowA.id, title: "甲" }]);
    assert.equal((await databaseOf(USER_B, outsider.id)).properties.length, 0);
  });

  test("同一张库的单向关联改成双向后补上反向，再打开不重复", async () => {
    const host = await createPage(USER_A, { title: "自关联回填" });
    const database = await createDatabase(USER_A, host.id, "page");
    const link = await addProperty(USER_A, database.id, {
      name: "自己",
      type: "relation",
      relation: { targetDatabaseId: database.id, twoWay: false },
    });
    const rowA = await addRow(USER_A, database.id, "甲");
    const rowB = await addRow(USER_A, database.id, "乙");
    await writeCell(USER_A, database.id, rowA.id, link.id, [rowB.id]);
    const opened = await patchProperty(USER_A, database.id, link.id, { relation: { twoWay: true } });
    assert.equal(opened.status, 200, opened.text);
    assert.equal(body(opened).relation.reversePropertyId, link.id);
    const linked = await rowsOf(USER_A, database.id);
    sameLinks(rowByTitle(linked, "甲").cells[link.id], [{ pageId: rowB.id, title: "乙" }]);
    sameLinks(rowByTitle(linked, "乙").cells[link.id], [{ pageId: rowA.id, title: "甲" }]);
    const repeated = await patchProperty(USER_A, database.id, link.id, { relation: { twoWay: true } });
    assert.equal(repeated.status, 200, repeated.text);
    const again = await rowsOf(USER_A, database.id);
    sameLinks(rowByTitle(again, "甲").cells[link.id], [{ pageId: rowB.id, title: "乙" }]);
    sameLinks(rowByTitle(again, "乙").cells[link.id], [{ pageId: rowA.id, title: "甲" }]);
    const closed = await patchProperty(USER_A, database.id, link.id, { relation: { twoWay: false } });
    assert.equal(closed.status, 200, closed.text);
    assert.equal(body(closed).relation.twoWay, false);
    const kept = await rowsOf(USER_A, database.id);
    sameLinks(rowByTitle(kept, "甲").cells[link.id], [{ pageId: rowB.id, title: "乙" }]);
    sameLinks(rowByTitle(kept, "乙").cells[link.id], [{ pageId: rowA.id, title: "甲" }]);
    const reopened = await patchProperty(USER_A, database.id, link.id, { relation: { twoWay: true } });
    assert.equal(reopened.status, 200, reopened.text);
    const restored = await rowsOf(USER_A, database.id);
    sameLinks(rowByTitle(restored, "甲").cells[link.id], [{ pageId: rowB.id, title: "乙" }]);
    sameLinks(rowByTitle(restored, "乙").cells[link.id], [{ pageId: rowA.id, title: "甲" }]);
    assert.equal((await databaseOf(USER_A, database.id)).properties.filter((item) => item.type === "relation").length, 1);
  });

  test("第 201 行上的旧链接改成双向后也会出现在对方行", async () => {
    const hostA = await createPage(USER_A, { title: "窗口外甲" });
    const hostB = await createPage(USER_A, { title: "窗口外乙" });
    const left = await createDatabase(USER_A, hostA.id, "page");
    const right = await createDatabase(USER_A, hostB.id, "page");
    const link = await addProperty(USER_A, left.id, {
      name: "对方",
      type: "relation",
      relation: { targetDatabaseId: right.id, twoWay: false },
    });
    let last = null;
    for (let index = 0; index < 201; index += 1) {
      last = await addRow(USER_A, left.id, `行${index}`);
    }
    const target = await addRow(USER_A, right.id, "乙");
    await writeCell(USER_A, left.id, last.id, link.id, [target.id]);
    const opened = await patchProperty(USER_A, left.id, link.id, { relation: { twoWay: true } });
    assert.equal(opened.status, 200, opened.text);
    const mirrorId = body(opened).relation.reversePropertyId;
    sameLinks(rowByTitle(await rowsOf(USER_A, right.id), "乙").cells[mirrorId], [{ pageId: last.id, title: "行200" }]);
    const source = await allRows(USER_A, left.id);
    assert.equal(source.length, 201);
    sameLinks(source.find((item) => item.id === last.id).cells[link.id], [{ pageId: target.id, title: "乙" }]);
    const firstPage = await rowsOf(USER_A, left.id, "?pageSize=50");
    assert.equal(firstPage.rows.some((item) => item.id === last.id), false);
  });

  test("反向会超过 100 条时改双向被拒绝，原来的链接还在", async () => {
    const hostA = await createPage(USER_A, { title: "上限甲" });
    const hostB = await createPage(USER_A, { title: "上限乙" });
    const left = await createDatabase(USER_A, hostA.id, "page");
    const right = await createDatabase(USER_A, hostB.id, "page");
    const link = await addProperty(USER_A, left.id, {
      name: "对方",
      type: "relation",
      relation: { targetDatabaseId: right.id, twoWay: false },
    });
    const target = await addRow(USER_A, right.id, "乙");
    const sources = [];
    for (let index = 0; index < 101; index += 1) {
      const row = await addRow(USER_A, left.id, `源${index}`);
      await writeCell(USER_A, left.id, row.id, link.id, [target.id]);
      sources.push(row);
    }
    const denied = await patchProperty(USER_A, left.id, link.id, { relation: { twoWay: true } });
    assertError(denied, 400, "VALIDATION_ERROR", "Invalid property value");
    const stored = (await databaseOf(USER_A, left.id)).properties.find((item) => item.id === link.id);
    assert.equal(stored.relation.twoWay, false);
    assert.equal(stored.relation.reversePropertyId, null);
    assert.equal((await databaseOf(USER_A, right.id)).properties.length, 0);
    const leftRows = await allRows(USER_A, left.id);
    assert.equal(leftRows.length, 101);
    sameLinks(leftRows.find((item) => item.id === sources[0].id).cells[link.id], [{ pageId: target.id, title: "乙" }]);
    sameLinks(leftRows.find((item) => item.id === sources[100].id).cells[link.id], [{ pageId: target.id, title: "乙" }]);
    assert.equal((await rowsOf(USER_A, right.id)).rows.length, 1);
  });

  test("对方行在垃圾箱里时改成双向，恢复后仍能看到旧链接", async () => {
    const hostA = await createPage(USER_A, { title: "暂隐甲" });
    const hostB = await createPage(USER_A, { title: "暂隐乙" });
    const left = await createDatabase(USER_A, hostA.id, "page");
    const right = await createDatabase(USER_A, hostB.id, "page");
    const link = await addProperty(USER_A, left.id, {
      name: "对方",
      type: "relation",
      relation: { targetDatabaseId: right.id, twoWay: false },
    });
    const rowA = await addRow(USER_A, left.id, "甲");
    const rowB = await addRow(USER_A, right.id, "乙");
    await writeCell(USER_A, left.id, rowA.id, link.id, [rowB.id]);
    const trashed = await send(USER_A, `/api/databases/${right.id}/rows/${rowB.id}`, { method: "DELETE" });
    assert.equal(trashed.status, 200, trashed.text);
    const opened = await patchProperty(USER_A, left.id, link.id, { relation: { twoWay: true } });
    assert.equal(opened.status, 200, opened.text);
    const mirrorId = body(opened).relation.reversePropertyId;
    assert.deepEqual(rowByTitle(await rowsOf(USER_A, left.id), "甲").cells[link.id], []);
    assert.equal((await rowsOf(USER_A, right.id)).rows.some((item) => item.id === rowB.id), false);
    const restored = await send(USER_A, `/api/trash/${rowB.id}/restore`, { method: "POST" });
    assert.equal(restored.status, 200, restored.text);
    sameLinks(rowByTitle(await rowsOf(USER_A, left.id), "甲").cells[link.id], [{ pageId: rowB.id, title: "乙" }]);
    sameLinks(rowByTitle(await rowsOf(USER_A, right.id), "乙").cells[mirrorId], [{ pageId: rowA.id, title: "甲" }]);
  });

  test("源行在垃圾箱里时改成双向，对方按看到的链接保存后，恢复仍留着原链接", async () => {
    const hostA = await createPage(USER_A, { title: "暂隐源" });
    const hostB = await createPage(USER_A, { title: "暂隐目标" });
    const left = await createDatabase(USER_A, hostA.id, "page");
    const right = await createDatabase(USER_A, hostB.id, "page");
    const link = await addProperty(USER_A, left.id, {
      name: "对方",
      type: "relation",
      relation: { targetDatabaseId: right.id, twoWay: false },
    });
    const hidden = await addRow(USER_A, left.id, "甲");
    const visible = await addRow(USER_A, left.id, "丙");
    const rowB = await addRow(USER_A, right.id, "乙");
    await writeCell(USER_A, left.id, hidden.id, link.id, [rowB.id]);
    await writeCell(USER_A, left.id, visible.id, link.id, [rowB.id]);
    const trashed = await send(USER_A, `/api/databases/${left.id}/rows/${hidden.id}`, { method: "DELETE" });
    assert.equal(trashed.status, 200, trashed.text);
    const opened = await patchProperty(USER_A, left.id, link.id, { relation: { twoWay: true } });
    assert.equal(opened.status, 200, opened.text);
    const mirrorId = body(opened).relation.reversePropertyId;
    sameLinks(rowByTitle(await rowsOf(USER_A, right.id), "乙").cells[mirrorId], [{ pageId: visible.id, title: "丙" }]);
    await writeCell(USER_A, right.id, rowB.id, mirrorId, [visible.id]);
    const restored = await send(USER_A, `/api/trash/${hidden.id}/restore`, { method: "POST" });
    assert.equal(restored.status, 200, restored.text);
    sameLinks(rowByTitle(await rowsOf(USER_A, left.id), "甲").cells[link.id], [{ pageId: rowB.id, title: "乙" }]);
    sameLinks(rowByTitle(await rowsOf(USER_A, left.id), "丙").cells[link.id], [{ pageId: rowB.id, title: "乙" }]);
    sameLinks(rowByTitle(await rowsOf(USER_A, right.id), "乙").cells[mirrorId], [{ pageId: visible.id, title: "丙" }]);
  });
});

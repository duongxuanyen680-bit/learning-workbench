import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assertError, openApi } from "../helpers/api-suite.mjs";
import { paragraph, USER_A, USER_B } from "../helpers/records.mjs";
import { readZipEntries } from "../helpers/zip.mjs";

const { send, sql, createPage, createDatabase, addRow, putBlocks, listPages, uploadFile } = await openApi();
const LIMIT_BYTES = 20 * 1024 * 1024;
const NOTE_NAME = "导出说明.txt";
const RAW_NAME = `../secret/${"n".repeat(90)}.txt`;

async function exportZip(user, payload) {
  return send(user, "/api/account/export", {
    method: "POST",
    body: payload === undefined ? "{}" : JSON.stringify(payload),
  });
}

/** 错误响应不是压缩包。 */
function assertSafeError(result, status, code, message) {
  assertError(result, status, code, message);
  assert.equal(result.bytes[0] === 0x50 && result.bytes[1] === 0x4b, false);
}

function expectedSafe(name) {
  let out = name.replaceAll("../", "_").replaceAll("..\\", "_");
  out = out.replace(/[^A-Za-z0-9._-]/g, "_");
  while (out.includes("..")) {
    out = out.replaceAll("..", "_");
  }
  out = out.slice(0, 80);
  return out.length > 0 ? out : "_";
}

async function readEntries(result) {
  assert.equal(result.status, 200, result.text);
  assert.equal(result.headers.get("content-type"), "application/zip");
  const disposition = result.headers.get("content-disposition") ?? "";
  assert.equal(disposition.includes("workbench.zip"), true);
  assert.equal(disposition.includes("\r"), false);
  assert.equal(disposition.includes("\n"), false);
  const entries = readZipEntries(result.bytes);
  const map = new Map();
  for (const entry of entries) {
    assert.equal(typeof entry.name, "string");
    assert.equal(map.has(entry.name), false, entry.name);
    map.set(entry.name, Buffer.from(entry.data));
  }
  return map;
}

function namesInclude(map, needle) {
  for (const name of map.keys()) {
    if (name.includes(needle)) {
      return true;
    }
  }
  return false;
}

describe("workspace zip export", { concurrency: false }, () => {
  test("空用户只有说明文件", async () => {
    const entries = await readEntries(await exportZip(null, {}));
    assert.deepEqual([...entries.keys()], [NOTE_NAME]);
    const note = entries.get(NOTE_NAME).toString("utf8");
    assert.equal(note.includes("计算结果"), true);
    assert.equal(note.includes("导入不写回"), true);
  });

  test("20 个短页不含文件时 2 秒内返回", async () => {
    for (let index = 0; index < 20; index += 1) {
      const page = await createPage(null, { title: `短页${index}` });
      await putBlocks(null, page.id, [paragraph(`b-${page.id}`, "a0", "短")]);
    }
    const started = performance.now();
    const entries = await readEntries(await exportZip(null, { includeFiles: true }));
    assert.equal(performance.now() - started < 2000, true, String(performance.now() - started));
    assert.equal([...entries.keys()].some((name) => name.startsWith("files/")), false);
    assert.equal([...entries.keys()].filter((name) => name.startsWith("pages/")).length, 20);
  });

  test("含一个 1MiB 文本文件时 2 秒内返回", async () => {
    const payload = Buffer.alloc(1024 * 1024, 0x61);
    const posted = await uploadFile(null, { name: "big.txt", pageId: null, bytes: payload });
    const started = performance.now();
    const entries = await readEntries(await exportZip(null, { includeFiles: true }));
    assert.equal(performance.now() - started < 2000, true, String(performance.now() - started));
    const file = entries.get(`files/${posted.id}/${expectedSafe("big.txt")}`);
    assert.ok(file);
    assert.deepEqual(file, payload);
  });

  test("甲的页、库和文件进包，乙、模板、垃圾箱和行页面不进", async () => {
    const page = await createPage(USER_A, { title: "甲的笔记" });
    await putBlocks(USER_A, page.id, [paragraph(`b-${page.id}`, "a0", "甲的句子")]);
    const host = await createPage(USER_A, { title: "甲的库" });
    const database = await createDatabase(USER_A, host.id);
    const { id: rowA } = await addRow(USER_A, database.id, "第一行");
    const { id: rowB } = await addRow(USER_A, database.id, "第二行");
    const createdTemplate = await send(USER_A, "/api/templates", {
      method: "POST",
      body: JSON.stringify({ kind: "page", title: "甲的模板", databaseId: null }),
    });
    assert.equal(createdTemplate.status, 201, createdTemplate.text);
    const template = createdTemplate.body;
    const trashed = await createPage(USER_A, { title: "甲丢掉的" });
    const removed = await send(USER_A, `/api/pages/${trashed.id}`, { method: "DELETE" });
    assert.equal(removed.status, 200, removed.text);
    const other = await createPage(USER_B, { title: "乙的秘密" });
    const bytes = Buffer.from("甲的附件字节\n");
    const file = await uploadFile(USER_A, { name: RAW_NAME, pageId: page.id, bytes });

    const markdown = await send(USER_A, `/api/pages/${page.id}/markdown`);
    const csv = await send(USER_A, `/api/databases/${database.id}/csv`);
    assert.equal(markdown.status, 200, markdown.text);
    assert.equal(csv.status, 200, csv.text);
    const entries = await readEntries(await exportZip(USER_A, { includeFiles: true }));
    assert.deepEqual(entries.get(`pages/${page.id}.md`), Buffer.from(markdown.bytes));
    assert.deepEqual(entries.get(`databases/${database.id}.csv`), Buffer.from(csv.bytes));
    const safe = expectedSafe(RAW_NAME);
    assert.equal(safe.includes("/"), false);
    assert.equal(safe.includes(".."), false);
    assert.equal(safe.length <= 80, true);
    assert.equal(/^[A-Za-z0-9._-]+$/.test(safe), true);
    assert.deepEqual(entries.get(`files/${file.id}/${safe}`), bytes);
    const note = entries.get(NOTE_NAME).toString("utf8");
    assert.equal(note.includes("计算结果"), true);
    assert.equal(note.includes("导入不写回"), true);
    const packed = Buffer.concat([...entries.values()]);
    assert.equal(packed.includes(Buffer.from(other.id)), false);
    assert.equal(namesInclude(entries, other.id), false);
    assert.equal(namesInclude(entries, template.pageId), false);
    assert.equal(namesInclude(entries, trashed.id), false);
    assert.equal(entries.has(`pages/${rowA}.md`), false);
    assert.equal(entries.has(`pages/${rowB}.md`), false);
    assert.equal(entries.has(`pages/${template.pageId}.md`), false);
    assert.equal(entries.has(`pages/${trashed.id}.md`), false);

    const again = await readEntries(await exportZip(USER_A, {}));
    assert.deepEqual([...again.keys()].sort(), [...entries.keys()].sort());
    for (const [name, data] of entries) {
      assert.deepEqual(again.get(name), data);
    }
  });

  test("元数据超过 20MiB 时整包拒绝，只要文字则不带文件", async () => {
    const { body: listed } = await send(USER_A, "/api/files");
    const file = listed.files.find((item) => item.name === RAW_NAME);
    assert.ok(file);
    sql(`UPDATE files SET byte_count = ${LIMIT_BYTES + 1} WHERE user_id = '${USER_A}' AND id = '${file.id}'`);
    const denied = await exportZip(USER_A, { includeFiles: true });
    assertSafeError(denied, 400, "VALIDATION_ERROR", "Export is too large");
    const textOnly = await readEntries(await exportZip(USER_A, { includeFiles: false }));
    assert.equal([...textOnly.keys()].some((name) => name.startsWith("files/")), false);
    assert.equal(textOnly.has(NOTE_NAME), true);
    assert.equal([...textOnly.keys()].some((name) => name.startsWith("pages/")), true);
  });

  test("超过 200 条就拒绝，刚好 200 条可以导出", { timeout: 180000 }, async () => {
    const have = (await listPages(USER_B)).length;
    const missing = 199 - have;
    assert.equal(missing > 0, true, String(have));
    let marked = null;
    for (let index = 0; index < missing; index += 1) {
      const page = await createPage(USER_B, { title: `乙的页${index}` });
      marked = page.id;
    }
    const full = await readEntries(await exportZip(USER_B, { includeFiles: false }));
    assert.equal(full.size, 200);
    assert.equal(full.has(`pages/${marked}.md`), true);
    assert.equal(full.has(NOTE_NAME), true);
    assert.equal([...full.keys()].some((name) => name.startsWith("files/")), false);
    await createPage(USER_B, { title: "乙的超限页" });
    const denied = await exportZip(USER_B, { includeFiles: false });
    assertSafeError(denied, 400, "VALIDATION_ERROR", "Export is too large");
  });
});

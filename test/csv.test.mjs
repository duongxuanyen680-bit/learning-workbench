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
const EXPORT_NOTE = "关联、汇总、公式、创建时间、编辑时间和文件列是计算结果。导入不写回这些列，列名保持不变，导回后由源列重算。";
const wranglerEnv = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" };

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
  const bytes = new Uint8Array(await response.arrayBuffer());
  return {
    status: response.status,
    bytes,
    headers: response.headers,
    text: new TextDecoder().decode(bytes),
  };
}

async function createPage(user, fields = {}) {
  const result = await send(user, "/api/pages", {
    method: "POST",
    body: JSON.stringify({ title: "页", ...fields }),
  });
  assert.equal(result.status, 201, result.text);
  return body(result);
}

async function createDatabase(user, pageId) {
  const result = await send(user, "/api/databases", {
    method: "POST",
    body: JSON.stringify({ pageId, placement: "page" }),
  });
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

async function addRow(user, databaseId, title) {
  const result = await send(user, `/api/databases/${databaseId}/rows`, {
    method: "POST",
    body: JSON.stringify({ title }),
  });
  assert.equal(result.status, 201, result.text);
  return body(result);
}

async function writeCell(user, databaseId, pageId, propertyId, value) {
  const result = await send(user, `/api/databases/${databaseId}/rows/${pageId}/cells`, {
    method: "PUT",
    body: JSON.stringify({ propertyId, value }),
  });
  assert.equal(result.status, 200, result.text);
  return body(result);
}

async function databaseOf(user, databaseId) {
  const result = await send(user, `/api/databases/${databaseId}`);
  assert.equal(result.status, 200, result.text);
  return body(result);
}

async function allRows(user, databaseId) {
  const rows = [];
  let cursor = null;
  for (;;) {
    const pathname = cursor === null ? `/api/databases/${databaseId}/rows` : `/api/databases/${databaseId}/rows?cursor=${encodeURIComponent(cursor)}`;
    const result = await send(user, pathname);
    assert.equal(result.status, 200, result.text);
    const page = body(result);
    rows.push(...page.rows);
    if (!page.nextCursor) {
      return rows;
    }
    cursor = page.nextCursor;
  }
}

function optionId(property, name) {
  const option = property.options.find((item) => item.name === name);
  assert.ok(option, name);
  return option.id;
}

function columnNames(properties) {
  const used = new Set(["标题"]);
  const names = ["标题"];
  for (const property of properties) {
    let name = property.name;
    if (used.has(name)) {
      let suffix = 2;
      while (used.has(`${property.name}_${suffix}`)) {
        suffix += 1;
      }
      name = `${property.name}_${suffix}`;
    }
    used.add(name);
    names.push(name);
  }
  return names;
}

function parseCsv(text) {
  assert.equal(text.charCodeAt(0) === 0xfeff, false);
  assert.equal(text.startsWith("\uFEFF"), false);
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
      continue;
    }
    if (char === ",") {
      row.push(field);
      field = "";
      continue;
    }
    if (char === "\r") {
      continue;
    }
    if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      continue;
    }
    field += char;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

async function exportCsv(user, databaseId) {
  return send(user, `/api/databases/${databaseId}/csv`);
}

async function importCsv(user, databaseId, csv, key, contentType = "text/csv; charset=utf-8") {
  const headers = {};
  if (contentType !== null) {
    headers["content-type"] = contentType;
  }
  if (key !== null && key !== undefined) {
    headers["Idempotency-Key"] = key;
  }
  return send(user, `/api/databases/${databaseId}/csv`, {
    method: "POST",
    headers,
    body: csv,
  });
}

async function openDatabase(user, title) {
  const host = await createPage(user, { title });
  return createDatabase(user, host.id);
}

function rowById(rows, id) {
  const row = rows.find((item) => item.id === id);
  assert.ok(row, id);
  return row;
}

describe("csv import export", { concurrency: false }, () => {
  before(async () => {
    previousDir = process.cwd();
    process.chdir(workerDir);
    persistDir = await mkdtemp(path.join(tmpdir(), "workbench-csv-"));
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

  test("文本、数字、复选框、日期、单选、多选、URL 追加后与文件一致，旧行还在", async () => {
    const database = await openDatabase(USER_A, "往返库");
    const textProp = await addProperty(USER_A, database.id, { name: "文本", type: "text" });
    const number = await addProperty(USER_A, database.id, { name: "数字", type: "number" });
    const checkbox = await addProperty(USER_A, database.id, { name: "复选", type: "checkbox" });
    const date = await addProperty(USER_A, database.id, { name: "日期", type: "date" });
    const select = await addProperty(USER_A, database.id, { name: "单选", type: "select", options: [{ name: "红" }, { name: "蓝" }] });
    const multi = await addProperty(USER_A, database.id, { name: "多选", type: "multi_select", options: [{ name: "甲" }, { name: "乙" }] });
    const url = await addProperty(USER_A, database.id, { name: "链接", type: "url" });
    const titled = await addProperty(USER_A, database.id, { name: "标题", type: "text" });
    const detail = await databaseOf(USER_A, database.id);
    const header = columnNames(detail.properties);
    assert.equal(header[0], "标题");
    assert.equal(header.includes("标题_2"), true);
    const old = await addRow(USER_A, database.id, "旧行");
    await writeCell(USER_A, database.id, old.id, textProp.id, "保持");
    await writeCell(USER_A, database.id, old.id, number.id, 1);
    await writeCell(USER_A, database.id, old.id, checkbox.id, false);
    await writeCell(USER_A, database.id, old.id, date.id, "2026-01-02");
    await writeCell(USER_A, database.id, old.id, select.id, optionId(select, "蓝"));
    await writeCell(USER_A, database.id, old.id, multi.id, [optionId(multi, "甲")]);
    await writeCell(USER_A, database.id, old.id, url.id, "https://example.com/old");
    await writeCell(USER_A, database.id, old.id, titled.id, "旧副");
    const before = await allRows(USER_A, database.id);
    const kept = rowById(before, old.id);
    const values = {
      标题: "新行",
      文本: "'=1+1",
      数字: "-3",
      复选: "true",
      日期: "2026-03-04",
      单选: "红",
      多选: "甲; 乙",
      链接: "https://example.com",
      标题_2: "副题",
    };
    const csv = `${header.join(",")}\r\n${header.map((name) => values[name]).join(",")}\r\n`;
    const imported = await importCsv(USER_A, database.id, csv, "csv-round", "text/csv");
    assert.equal(imported.status, 201, imported.text);
    const parsed = body(imported);
    assert.deepEqual(Object.keys(parsed).sort(), ["rowIds"]);
    assert.equal(parsed.rowIds.length, 1);
    const rows = await allRows(USER_A, database.id);
    assert.equal(rows.length, 2);
    const still = rowById(rows, old.id);
    assert.equal(still.title, "旧行");
    assert.deepEqual(still.cells, kept.cells);
    const created = rowById(rows, parsed.rowIds[0]);
    assert.equal(created.title, "新行");
    assert.equal(created.cells[textProp.id], "=1+1");
    assert.equal(created.cells[number.id], -3);
    assert.equal(created.cells[checkbox.id], true);
    assert.equal(created.cells[date.id], "2026-03-04");
    assert.equal(created.cells[select.id], optionId(select, "红"));
    assert.deepEqual(created.cells[multi.id], [optionId(multi, "甲"), optionId(multi, "乙")]);
    assert.equal(created.cells[url.id], "https://example.com");
    assert.equal(created.cells[titled.id], "副题");
    const exported = await exportCsv(USER_A, database.id);
    assert.equal(exported.status, 200, exported.text);
    assert.equal(exported.headers.get("content-type"), "text/csv; charset=utf-8");
    assert.equal(exported.bytes[0] === 0xef, false);
    const table = parseCsv(exported.text);
    assert.deepEqual(table[0], header);
    const again = table.find((line) => line[0] === "新行");
    assert.ok(again);
    assert.equal(again[header.indexOf("文本")], "'=1+1");
    assert.equal(again[header.indexOf("数字")], "-3");
    assert.equal(exported.text.includes("'-3"), false);
    assert.equal(again[header.indexOf("多选")], "甲; 乙");
    assert.equal(again[header.indexOf("标题_2")], "副题");
  });

  test("`=1+1`、`+5` 和 `@` 导出带前导单引号，导回没有前导单引号", async () => {
    const database = await openDatabase(USER_A, "前缀库");
    await addProperty(USER_A, database.id, { name: "文本", type: "text" });
    const file = "标题,文本\r\n甲,'=1+1\r\n乙,'+5\r\n丙,'@sum\r\n";
    const imported = await importCsv(USER_A, database.id, file, "csv-prefix", "text/csv");
    assert.equal(imported.status, 201, imported.text);
    const rows = await allRows(USER_A, database.id);
    assert.deepEqual(rows.map((row) => row.title).sort(), ["丙", "乙", "甲"]);
    const byTitle = new Map(rows.map((row) => [row.title, Object.values(row.cells)[0]]));
    assert.equal(byTitle.get("甲"), "=1+1");
    assert.equal(byTitle.get("乙"), "+5");
    assert.equal(byTitle.get("丙"), "@sum");
    const exported = await exportCsv(USER_A, database.id);
    assert.equal(exported.status, 200, exported.text);
    assert.equal(exported.bytes[0] === 0xef, false);
    const table = parseCsv(exported.text);
    const titles = new Map(table.slice(1).map((line) => [line[0], line[1]]));
    assert.equal(titles.get("甲"), "'=1+1");
    assert.equal(titles.get("乙"), "'+5");
    assert.equal(titles.get("丙"), "'@sum");
  });

  test("`-3` 导出没有前导单引号，文本 `'-3` 往返仍带单引号", async () => {
    const numbers = await openDatabase(USER_A, "数字库");
    await addProperty(USER_A, numbers.id, { name: "数字", type: "number" });
    const numeric = "标题,数字\r\n甲,-3\r\n";
    const importedNumber = await importCsv(USER_A, numbers.id, numeric, "csv-minus", "text/csv");
    assert.equal(importedNumber.status, 201, importedNumber.text);
    const numberRows = await allRows(USER_A, numbers.id);
    assert.equal(numberRows[0].cells[Object.keys(numberRows[0].cells)[0]], -3);
    const exportedNumber = await exportCsv(USER_A, numbers.id);
    assert.equal(exportedNumber.status, 200, exportedNumber.text);
    assert.equal(exportedNumber.text, numeric);
    const texts = await openDatabase(USER_A, "引号减号库");
    await addProperty(USER_A, texts.id, { name: "文本", type: "text" });
    const quotedMinus = "标题,文本\r\n甲,'-3\r\n";
    const importedText = await importCsv(USER_A, texts.id, quotedMinus, "csv-quoted-minus", "text/csv");
    assert.equal(importedText.status, 201, importedText.text);
    const textRows = await allRows(USER_A, texts.id);
    assert.equal(textRows[0].cells[Object.keys(textRows[0].cells)[0]], "'-3");
    const exportedText = await exportCsv(USER_A, texts.id);
    assert.equal(exportedText.status, 200, exportedText.text);
    assert.equal(exportedText.text, quotedMinus);
  });

  test("原格 `'=x` 往返后仍是 `'=x`", async () => {
    const database = await openDatabase(USER_A, "单引号等号库");
    await addProperty(USER_A, database.id, { name: "文本", type: "text" });
    const file = "标题,文本\r\n甲,''=x\r\n";
    const imported = await importCsv(USER_A, database.id, file, "csv-apostrophe", "text/csv");
    assert.equal(imported.status, 201, imported.text);
    const rows = await allRows(USER_A, database.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].cells[Object.keys(rows[0].cells)[0]], "'=x");
    const exported = await exportCsv(USER_A, database.id);
    assert.equal(exported.status, 200, exported.text);
    assert.equal(exported.bytes[0] === 0xef, false);
    assert.equal(exported.text, file);
  });

  test("未知列 400，行数不变", async () => {
    const database = await openDatabase(USER_A, "未知列库");
    const kept = await addRow(USER_A, database.id, "留下");
    const named = await importCsv(USER_A, database.id, "标题,没有这列\r\n甲,1\r\n", "csv-unknown-name");
    assertError(named, 400, "VALIDATION_ERROR", "Unknown column");
    const longer = await importCsv(USER_A, database.id, "标题\r\n甲,多出来\r\n", "csv-unknown-extra");
    assertError(longer, 400, "VALIDATION_ERROR", "Unknown column");
    const rows = await allRows(USER_A, database.id);
    assert.deepEqual(rows.map((row) => row.id), [kept.id]);
  });

  test("未知选项 400，行数不变", async () => {
    const database = await openDatabase(USER_A, "未知选项库");
    await addProperty(USER_A, database.id, { name: "单选", type: "select", options: [{ name: "红" }] });
    const kept = await addRow(USER_A, database.id, "留下");
    const denied = await importCsv(USER_A, database.id, "标题,单选\r\n甲,没有\r\n", "csv-bad-option");
    assertError(denied, 400, "VALIDATION_ERROR", "Invalid property value");
    const rows = await allRows(USER_A, database.id);
    assert.deepEqual(rows.map((row) => row.id), [kept.id]);
  });

  test("重复列 400，行数不变", async () => {
    const database = await openDatabase(USER_A, "重复列库");
    await addProperty(USER_A, database.id, { name: "文本", type: "text" });
    const kept = await addRow(USER_A, database.id, "留下");
    const denied = await importCsv(USER_A, database.id, "标题,文本,文本\r\n甲,1,2\r\n", "csv-duplicate");
    assertError(denied, 400, "VALIDATION_ERROR", "Duplicate column");
    const rows = await allRows(USER_A, database.id);
    assert.deepEqual(rows.map((row) => row.id), [kept.id]);
  });

  test("1001 行 400，行数不变", async () => {
    const database = await openDatabase(USER_A, "太多行库");
    const kept = await addRow(USER_A, database.id, "留下");
    let csv = "标题\r\n";
    for (let index = 0; index < 1001; index += 1) {
      csv += `r${index}\r\n`;
    }
    const denied = await importCsv(USER_A, database.id, csv, "csv-too-many-rows");
    assertError(denied, 400, "VALIDATION_ERROR", "Too many rows");
    const rows = await allRows(USER_A, database.id);
    assert.deepEqual(rows.map((row) => row.id), [kept.id]);
  });

  test("41 列 400，行数不变", async () => {
    const database = await openDatabase(USER_A, "太多列库");
    const kept = await addRow(USER_A, database.id, "留下");
    const names = ["标题"];
    for (let index = 0; index < 40; index += 1) {
      names.push(`c${index}`);
    }
    const csv = `${names.join(",")}\r\n甲${",x".repeat(40)}\r\n`;
    const denied = await importCsv(USER_A, database.id, csv, "csv-too-many-columns");
    assertError(denied, 400, "VALIDATION_ERROR", "Too many columns");
    const rows = await allRows(USER_A, database.id);
    assert.deepEqual(rows.map((row) => row.id), [kept.id]);
  });

  test("超过 100 万字节 400，行数不变", async () => {
    const database = await openDatabase(USER_A, "太大库");
    const kept = await addRow(USER_A, database.id, "留下");
    const denied = await importCsv(USER_A, database.id, "x".repeat(1_000_001), "csv-huge");
    assertError(denied, 400, "VALIDATION_ERROR", "Import is too large");
    const rows = await allRows(USER_A, database.id);
    assert.deepEqual(rows.map((row) => row.id), [kept.id]);
  });

  test("未闭合引号返回 400，行数不变", async () => {
    const database = await openDatabase(USER_A, "坏语法库");
    const kept = await addRow(USER_A, database.id, "留下");
    const denied = await importCsv(USER_A, database.id, "标题\r\n\"甲\r\n", "csv-broken");
    assert.equal(denied.status, 400, denied.text);
    const parsed = body(denied);
    assert.equal(parsed.error.code, "VALIDATION_ERROR");
    assert.equal(parsed.error.message.startsWith("CSV line "), true);
    const rows = await allRows(USER_A, database.id);
    assert.deepEqual(rows.map((row) => row.id), [kept.id]);
  });

  test("缺幂等键 400", async () => {
    const database = await openDatabase(USER_A, "缺键库");
    const kept = await addRow(USER_A, database.id, "留下");
    const denied = await importCsv(USER_A, database.id, "标题\r\n甲\r\n", null);
    assertError(denied, 400, "VALIDATION_ERROR", "Idempotency key is required");
    const rows = await allRows(USER_A, database.id);
    assert.deepEqual(rows.map((row) => row.id), [kept.id]);
  });

  test("Content-Type 不是 text/csv 时 400", async () => {
    const database = await openDatabase(USER_A, "类型库");
    const kept = await addRow(USER_A, database.id, "留下");
    const denied = await importCsv(USER_A, database.id, "标题\r\n甲\r\n", "csv-type", "application/json");
    assertError(denied, 400, "VALIDATION_ERROR", "Content-Type must be text/csv");
    const rows = await allRows(USER_A, database.id);
    assert.deepEqual(rows.map((row) => row.id), [kept.id]);
  });

  test("同一幂等键返回同一批 rowIds，行数不增加", async () => {
    const database = await openDatabase(USER_A, "幂等库");
    const kept = await addRow(USER_A, database.id, "旧行");
    const csv = "标题\r\n甲\r\n乙\r\n";
    const first = await importCsv(USER_A, database.id, csv, "csv-once");
    assert.equal(first.status, 201, first.text);
    const ids = body(first).rowIds;
    assert.equal(ids.length, 2);
    const second = await importCsv(USER_A, database.id, csv, "csv-once");
    assert.equal(second.status, 201, second.text);
    assert.deepEqual(body(second).rowIds, ids);
    const rows = await allRows(USER_A, database.id);
    assert.equal(rows.length, 3);
    assert.equal(rows.some((row) => row.id === kept.id), true);
    assert.deepEqual(ids.map((id) => rowById(rows, id).title), ["甲", "乙"]);
  });

  test("同一幂等键配不同正文返回 400，行数不增加", async () => {
    const database = await openDatabase(USER_A, "幂等冲突库");
    const first = await importCsv(USER_A, database.id, "标题\r\n甲\r\n", "csv-clash");
    assert.equal(first.status, 201, first.text);
    const denied = await importCsv(USER_A, database.id, "标题\r\n乙\r\n", "csv-clash");
    assertError(denied, 400, "VALIDATION_ERROR", "Idempotency key was reused with a different import");
    const rows = await allRows(USER_A, database.id);
    assert.deepEqual(rows.map((row) => row.title), ["甲"]);
  });

  test("同一幂等键正文相同不新增行，换一把键才会新增", async () => {
    const database = await openDatabase(USER_A, "幂等长短对照库");
    const csv = "标题\r\n甲\r\n乙\r\n";
    const first = await importCsv(USER_A, database.id, csv, "csv-same-body");
    assert.equal(first.status, 201, first.text);
    const ids = body(first).rowIds;
    const replay = await importCsv(USER_A, database.id, csv, "csv-same-body");
    assert.equal(replay.status, 201, replay.text);
    assert.deepEqual(body(replay).rowIds, ids);
    const other = await importCsv(USER_A, database.id, "标题\r\n丁\r\n", "csv-other-body");
    assert.equal(other.status, 201, other.text);
    const rows = await allRows(USER_A, database.id);
    assert.deepEqual(rows.map((row) => row.title), ["甲", "乙", "丁"]);
    assert.equal(rows.filter((row) => ids.includes(row.id)).length, 2);
  });

  test("同一幂等键正文变长时不新增行", async () => {
    const database = await openDatabase(USER_A, "幂等变长库");
    const first = await importCsv(USER_A, database.id, "标题\r\n甲\r\n乙\r\n", "csv-longer");
    assert.equal(first.status, 201, first.text);
    const denied = await importCsv(USER_A, database.id, "标题\r\n甲\r\n乙\r\n丙\r\n", "csv-longer");
    assertError(denied, 400, "VALIDATION_ERROR", "Idempotency key was reused with a different import");
    const rows = await allRows(USER_A, database.id);
    assert.deepEqual(rows.map((row) => row.title), ["甲", "乙"]);
  });

  test("同一幂等键正文变短时不新增行，原来的行还在", async () => {
    const database = await openDatabase(USER_A, "幂等变短库");
    const first = await importCsv(USER_A, database.id, "标题\r\n甲\r\n乙\r\n", "csv-shorter");
    assert.equal(first.status, 201, first.text);
    const denied = await importCsv(USER_A, database.id, "标题\r\n甲\r\n", "csv-shorter");
    assertError(denied, 400, "VALIDATION_ERROR", "Idempotency key was reused with a different import");
    const rows = await allRows(USER_A, database.id);
    assert.deepEqual(rows.map((row) => row.title), ["甲", "乙"]);
  });

  test("公式列出现在导出里且列名不变，导入后公式源不变，新行由源列重算出同一数字", async () => {
    const database = await openDatabase(USER_A, "公式库");
    const left = await addProperty(USER_A, database.id, { name: "甲", type: "number" });
    const right = await addProperty(USER_A, database.id, { name: "乙", type: "number" });
    const formula = await addProperty(USER_A, database.id, {
      name: "公式",
      type: "formula",
      formula: { source: 'prop("甲")+prop("乙")' },
    });
    const created = await addProperty(USER_A, database.id, { name: "创建", type: "created_time" });
    const edited = await addProperty(USER_A, database.id, { name: "编辑", type: "edited_time" });
    const file = await addProperty(USER_A, database.id, { name: "文件", type: "file" });
    const bytes = new TextEncoder().encode("笔记");
    const reserved = await send(USER_A, "/api/files", {
      method: "POST",
      body: JSON.stringify({ name: "笔记.txt", contentType: "text/plain", byteCount: bytes.byteLength }),
    });
    assert.equal(reserved.status, 201, reserved.text);
    const posted = body(reserved);
    const uploaded = await send(USER_A, posted.uploadPath, { method: "PUT", body: bytes });
    assert.equal(uploaded.status, 200, uploaded.text);
    const sample = await addRow(USER_A, database.id, "样本");
    await writeCell(USER_A, database.id, sample.id, left.id, 1);
    await writeCell(USER_A, database.id, sample.id, right.id, 2);
    await writeCell(USER_A, database.id, sample.id, file.id, posted.id);
    const before = rowById(await allRows(USER_A, database.id), sample.id);
    assert.equal(before.cells[formula.id], 3);
    const exported = await exportCsv(USER_A, database.id);
    assert.equal(exported.status, 200, exported.text);
    assert.equal(exported.text.includes('prop("甲")'), false);
    const table = parseCsv(exported.text);
    assert.deepEqual(table[0], columnNames((await databaseOf(USER_A, database.id)).properties));
    assert.equal(table[0].includes("公式"), true);
    assert.equal(table[0].includes("创建"), true);
    assert.equal(table[0].includes("编辑"), true);
    assert.equal(table[0].includes("文件"), true);
    const line = table.find((item) => item[0] === "样本");
    assert.ok(line);
    assert.equal(line[table[0].indexOf("甲")], "1");
    assert.equal(line[table[0].indexOf("乙")], "2");
    assert.equal(line[table[0].indexOf("公式")], "3");
    assert.equal(line[table[0].indexOf("文件")], "笔记.txt");
    assert.equal(line[table[0].indexOf("创建")], before.cells[created.id]);
    assert.equal(line[table[0].indexOf("编辑")], before.cells[edited.id]);
    const imported = await importCsv(USER_A, database.id, exported.text, "csv-formula");
    assert.equal(imported.status, 201, imported.text);
    const source = (await databaseOf(USER_A, database.id)).properties.find((item) => item.id === formula.id);
    assert.equal(source.formula.source, 'prop("甲")+prop("乙")');
    const rows = await allRows(USER_A, database.id);
    assert.equal(rows.length, 2);
    const still = rowById(rows, sample.id);
    assert.equal(still.cells[formula.id], 3);
    assert.equal(still.cells[left.id], 1);
    assert.equal(still.cells[right.id], 2);
    assert.equal(still.cells[created.id], before.cells[created.id]);
    assert.deepEqual(still.cells[file.id], before.cells[file.id]);
    const added = rowById(rows, body(imported).rowIds[0]);
    assert.equal(added.title, "样本");
    assert.equal(added.cells[left.id], 1);
    assert.equal(added.cells[right.id], 2);
    assert.equal(added.cells[formula.id], 3);
    assert.equal(added.cells[file.id], null);
    assert.notEqual(added.cells[created.id], before.cells[created.id]);
    assert.equal(added.cells[created.id], added.createdAt);
    assert.equal(added.cells[edited.id], added.updatedAt);
  });

  test("关联和汇总列出现计算结果，导入不新建关联，旧行不变", async () => {
    const taskHost = await createPage(USER_A, { title: "任务页" });
    const boardHost = await createPage(USER_A, { title: "看板页" });
    const tasks = await createDatabase(USER_A, taskHost.id);
    const board = await createDatabase(USER_A, boardHost.id);
    const score = await addProperty(USER_A, tasks.id, { name: "分", type: "number" });
    const link = await addProperty(USER_A, board.id, {
      name: "任务",
      type: "relation",
      relation: { targetDatabaseId: tasks.id, twoWay: false },
    });
    const sum = await addProperty(USER_A, board.id, {
      name: "总和",
      type: "rollup",
      rollup: { relationPropertyId: link.id, targetPropertyId: score.id, fn: "sum" },
    });
    const task = await addRow(USER_A, tasks.id, "任务甲");
    await writeCell(USER_A, tasks.id, task.id, score.id, 10);
    const card = await addRow(USER_A, board.id, "看板甲");
    await writeCell(USER_A, board.id, card.id, link.id, [task.id]);
    const beforeTasks = await allRows(USER_A, tasks.id);
    const beforeCard = rowById(await allRows(USER_A, board.id), card.id);
    assert.equal(beforeCard.cells[sum.id], 10);
    const exported = await exportCsv(USER_A, board.id);
    assert.equal(exported.status, 200, exported.text);
    const table = parseCsv(exported.text);
    assert.deepEqual(table[0], ["标题", "任务", "总和"]);
    assert.deepEqual(table[1], ["看板甲", "任务甲", "10"]);
    const imported = await importCsv(USER_A, board.id, exported.text, "csv-relation");
    assert.equal(imported.status, 201, imported.text);
    const detail = await databaseOf(USER_A, board.id);
    const relation = detail.properties.find((item) => item.id === link.id);
    const rollup = detail.properties.find((item) => item.id === sum.id);
    assert.equal(relation.relation.targetDatabaseId, tasks.id);
    assert.equal(relation.relation.twoWay, false);
    assert.equal(rollup.rollup.fn, "sum");
    assert.equal(rollup.rollup.relationPropertyId, link.id);
    assert.equal(rollup.rollup.targetPropertyId, score.id);
    const boardRows = await allRows(USER_A, board.id);
    assert.equal(boardRows.length, 2);
    const still = rowById(boardRows, card.id);
    assert.deepEqual(still.cells[link.id], [{ pageId: task.id, title: "任务甲" }]);
    assert.equal(still.cells[sum.id], 10);
    const added = rowById(boardRows, body(imported).rowIds[0]);
    assert.deepEqual(added.cells[link.id], []);
    assert.equal(added.cells[sum.id], 0);
    assert.deepEqual(await allRows(USER_A, tasks.id), beforeTasks);
  });

  test("响应头里的导出说明写明计算结果和导入不写回", async () => {
    const database = await openDatabase(USER_A, "说明库");
    await addRow(USER_A, database.id, "一行");
    const exported = await exportCsv(USER_A, database.id);
    assert.equal(exported.status, 200, exported.text);
    const note = exported.headers.get("x-workbench-export-note");
    assert.equal(typeof note, "string");
    assert.equal(note.includes("%"), true);
    assert.equal(note.includes("关"), false);
    assert.equal(decodeURIComponent(note), EXPORT_NOTE);
    assert.equal(exported.text.includes(EXPORT_NOTE), false);
    assert.equal(exported.text.startsWith("\uFEFF"), false);
    assert.equal(exported.bytes[0] === 0xef, false);
    assert.equal(exported.text.startsWith("标题\r\n"), true);
  });

  test("别人导入是 404，对方行数不变", async () => {
    const secret = "乙不该看见的库标题";
    const database = await openDatabase(USER_A, secret);
    const textProp = await addProperty(USER_A, database.id, { name: "文本", type: "text" });
    const row = await addRow(USER_A, database.id, "机密行");
    await writeCell(USER_A, database.id, row.id, textProp.id, "机密格子");
    const read = await exportCsv(USER_B, database.id);
    assertError(read, 404, "NOT_FOUND", "Not found");
    assert.equal(read.text.includes(secret), false);
    assert.equal(read.text.includes("机密格子"), false);
    const denied = await importCsv(USER_B, database.id, "标题\r\n偷\r\n", "csv-steal");
    assertError(denied, 404, "NOT_FOUND", "Not found");
    assert.equal(denied.text.includes("机密格子"), false);
    const rows = await allRows(USER_A, database.id);
    assert.deepEqual(rows.map((item) => item.id), [row.id]);
    assert.equal(rows[0].cells[textProp.id], "机密格子");
  });

  test("50 行 CSV 的 GET 在 2 秒内返回 200，正文含最后一行标题", async () => {
    const database = await openDatabase(USER_A, "五十行库");
    for (let index = 0; index < 50; index += 1) {
      const title = index === 49 ? "第五十行结束句" : `行${index}`;
      await addRow(USER_A, database.id, title);
    }
    const started = performance.now();
    const exported = await exportCsv(USER_A, database.id);
    const elapsed = performance.now() - started;
    assert.equal(exported.status, 200, exported.text);
    assert.equal(exported.text.includes("第五十行结束句"), true);
    assert.equal(elapsed < 2000, true, String(elapsed));
  });
});

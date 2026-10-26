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
const HEADER = "x-workbench-test-user";
const CLOCK = "x-workbench-test-now";
const wranglerEnv = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" };

let persistDir;
let worker;
let previousDir;
let database;
let formula;
let sample;
let numberId;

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

function clock(ms) {
  return { [CLOCK]: String(ms) };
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

async function setFormula(source, headers) {
  return send(USER_A, `/api/databases/${database.id}/properties/${formula.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ formula: { source } }),
  });
}

async function readFormula(headers) {
  const listed = await send(USER_A, `/api/databases/${database.id}/rows`, { headers });
  assert.equal(listed.status, 200, listed.text);
  const row = body(listed).rows.find((item) => item.id === sample.id);
  assert.ok(row);
  return row.cells[formula.id];
}

async function expectFormula(source, expected, headers) {
  const saved = await setFormula(source, headers);
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual(await readFormula(headers), expected);
}

async function allRows(databaseId) {
  const rows = [];
  let cursor = null;
  const started = performance.now();
  for (;;) {
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
    const result = await send(USER_A, `/api/databases/${databaseId}/rows${query}`);
    assert.equal(result.status, 200, result.text);
    const page = body(result);
    rows.push(...page.rows);
    if (!page.nextCursor) {
      return { rows, ms: performance.now() - started };
    }
    cursor = page.nextCursor;
  }
}

describe("formula", { concurrency: false }, () => {
  before(async () => {
    previousDir = process.cwd();
    process.chdir(workerDir);
    persistDir = await mkdtemp(path.join(tmpdir(), "workbench-formula-"));
    execFileSync(
      wranglerBin,
      ["d1", "migrations", "apply", "workbench", "--local", "--persist-to", persistDir, "-c", "wrangler.jsonc"],
      { cwd: workerDir, env: wranglerEnv, stdio: "pipe" },
    );
    worker = await startWorker();
    const host = await createPage(USER_A, { title: "公式页" });
    database = await createDatabase(USER_A, host.id);
    const number = await addProperty(USER_A, database.id, { name: "数字", type: "number" });
    numberId = number.id;
    await addProperty(USER_A, database.id, { name: "空数", type: "number" });
    const text = await addProperty(USER_A, database.id, { name: "文本", type: "text" });
    await addProperty(USER_A, database.id, { name: "复选", type: "checkbox" });
    const date = await addProperty(USER_A, database.id, { name: "日期", type: "date" });
    formula = await addProperty(USER_A, database.id, {
      name: "公式",
      type: "formula",
      formula: { source: "1" },
    });
    sample = await addRow(USER_A, database.id, "样本");
    await writeCell(USER_A, database.id, sample.id, number.id, 10);
    await writeCell(USER_A, database.id, sample.id, text.id, "你好");
    await writeCell(USER_A, database.id, sample.id, date.id, "2026-01-15");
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

  test("abs 的正常值、空值和类型错误", async () => {
    await expectFormula("abs(-3)", 3);
    await expectFormula('abs(prop("空数"))', null);
    await expectFormula('abs("a")', { error: "type" });
  });

  test("round 与 Math.round 相同，空值和类型错误分开", async () => {
    await expectFormula("round(1.5)", 2);
    await expectFormula("round(-1.5)", -1);
    await expectFormula('round(prop("空数"))', null);
    await expectFormula('round("a")', { error: "type" });
  });

  test("min 的正常值、空值和类型错误", async () => {
    await expectFormula("min(3, 1, 2)", 1);
    await expectFormula('min(1, prop("空数"))', null);
    await expectFormula('min(1, "a")', { error: "type" });
  });

  test("max 的正常值、空值和类型错误", async () => {
    await expectFormula("max(3, 1, 2)", 3);
    await expectFormula('max(1, prop("空数"))', null);
    await expectFormula("max(1, true)", { error: "type" });
  });

  test("mod 的正常值、空值、除零和类型错误", async () => {
    await expectFormula("mod(7, 3)", 1);
    await expectFormula('mod(prop("空数"), 2)', null);
    await expectFormula("mod(7, 0)", { error: "divide" });
    await expectFormula('mod("a", 2)', { error: "type" });
  });

  test("if 空条件走否则，没走到的分支不算", async () => {
    await expectFormula("if(true, 2, 3)", 2);
    await expectFormula('if(prop("空数"), 1, 2)', 2);
    await expectFormula("if(1, 2, 3)", { error: "type" });
    await expectFormula("if(true, 1, 1 / 0)", 1);
    await expectFormula("if(false, 1 / 0, 2)", 2);
  });

  test("and 短路 false，空值留下空，非布尔是类型错误", async () => {
    await expectFormula("and(true, true)", true);
    await expectFormula('and(true, prop("空数"))', null);
    await expectFormula('and(prop("空数"), false)', false);
    await expectFormula("and(false, 1 / 0)", false);
    await expectFormula('and(true, "a")', { error: "type" });
  });

  test("or 短路 true，空值留下空，非布尔是类型错误", async () => {
    await expectFormula("or(false, true)", true);
    await expectFormula('or(false, prop("空数"))', null);
    await expectFormula('or(prop("空数"), true)', true);
    await expectFormula("or(true, 1 / 0)", true);
    await expectFormula("or(false, 1)", { error: "type" });
  });

  test("not 的正常值、空值和类型错误", async () => {
    await expectFormula("not(false)", true);
    await expectFormula('not(prop("空数"))', null);
    await expectFormula("not(1)", { error: "type" });
  });

  test("empty 把空和空串当空，0 和 false 不当空", async () => {
    await expectFormula('empty("")', true);
    await expectFormula('empty(prop("空数"))', true);
    await expectFormula("empty(0)", false);
    await expectFormula("empty(false)", false);
    await expectFormula("empty(1)", false);
  });

  test("concat 拼字，空当空串，错误原样传出", async () => {
    await expectFormula('concat("你", "好")', "你好");
    await expectFormula('concat("a", prop("空数"), "b")', "ab");
    await expectFormula("concat(1, true)", "1true");
    await expectFormula("concat(1 / 0)", { error: "divide" });
  });

  test("length 按码点，空是 0，非文字是类型错误", async () => {
    await expectFormula('length("你好")', 2);
    await expectFormula('length(prop("空数"))', 0);
    await expectFormula("length(1)", { error: "type" });
  });

  test("slice 按码点切，空是空，负数是类型错误，超出夹到末尾", async () => {
    await expectFormula('slice("你好", 0, 1)', "你");
    await expectFormula('slice(prop("空数"), 0, 1)', null);
    await expectFormula('slice("你好", -1, 1)', { error: "type" });
    await expectFormula('slice("你好", 0, 9)', "你好");
  });

  test("contains 找到子串，空是 false，非文字是类型错误", async () => {
    await expectFormula('contains("你好", "好")', true);
    await expectFormula('contains(prop("空数"), "a")', false);
    await expectFormula('contains(1, "a")', { error: "type" });
  });

  test("replace 只换第一处，原文空则空，空查找是类型错误", async () => {
    await expectFormula('replace("aba", "a", "x")', "xba");
    await expectFormula('replace(prop("空数"), "a", "b")', null);
    await expectFormula('replace("aba", "", "x")', { error: "type" });
  });

  test("lower 的正常值、空值和类型错误", async () => {
    await expectFormula('lower("AbC")', "abc");
    await expectFormula('lower(prop("空数"))', null);
    await expectFormula("lower(1)", { error: "type" });
  });

  test("upper 的正常值、空值和类型错误", async () => {
    await expectFormula('upper("AbC")', "ABC");
    await expectFormula('upper(prop("空数"))', null);
    await expectFormula("upper(1)", { error: "type" });
  });

  test("now 用测试时钟的 UTC 日期，多写参数保存失败且旧公式还在", async () => {
    const ms = Date.UTC(2026, 0, 15, 3, 4, 5);
    await expectFormula("now()", "2026-01-15", clock(ms));
    const reset = await setFormula("1");
    assert.equal(reset.status, 200, reset.text);
    const extra = await setFormula("now(1)");
    assertError(extra, 400, "VALIDATION_ERROR", "Invalid formula");
    const stored = (await databaseOf(USER_A, database.id)).properties.find((item) => item.id === formula.id);
    assert.equal(stored.formula.source, "1");
    assert.equal(await readFormula(), 1);
  });

  test("now 在 16:30Z 按台北时间是下一天", async () => {
    const ms = Date.UTC(2026, 0, 15, 16, 30, 0);
    await expectFormula("now()", "2026-01-16", clock(ms));
  });

  test("dateAdd 按天进位，月末夹到最后一天，空和坏单位分开", async () => {
    await expectFormula('dateAdd("2026-01-15", 3, "day")', "2026-01-18");
    await expectFormula('dateAdd("2026-01-31", 1, "month")', "2026-02-28");
    await expectFormula('dateAdd("2024-01-31", 1, "month")', "2024-02-29");
    await expectFormula('dateAdd(prop("空数"), 1, "day")', null);
    await expectFormula('dateAdd("2026-01-15", prop("空数"), "day")', null);
    await expectFormula('dateAdd("2026-01-15", 1, "week")', { error: "type" });
  });

  test("dateBetween 按日历相减，可以是负数", async () => {
    await expectFormula('dateBetween("2026-01-15", "2026-03-15", "month")', 2);
    await expectFormula('dateBetween("2026-03-15", "2026-01-15", "day")', -59);
    await expectFormula('dateBetween("2020-01-01", "2024-01-01", "year")', 4);
    await expectFormula('dateBetween(prop("空数"), "2026-01-15", "day")', null);
    await expectFormula('dateBetween("2026-01-15", "2026-03-15", "week")', { error: "type" });
  });

  test("formatDate 取出日期，空和坏值分开", async () => {
    await expectFormula('formatDate("2026-01-15T03:04:05.000Z")', "2026-01-15");
    await expectFormula('formatDate(prop("日期"))', "2026-01-15");
    await expectFormula('formatDate(prop("空数"))', null);
    await expectFormula('formatDate("hello")', { error: "type" });
  });

  test("year 取出年份，空和坏值分开", async () => {
    await expectFormula('year("2026-01-15")', 2026);
    await expectFormula('year(prop("空数"))', null);
    await expectFormula('year("nope")', { error: "type" });
  });

  test("month 取出月份，空和坏值分开", async () => {
    await expectFormula('month("2026-01-15")', 1);
    await expectFormula('month(prop("空数"))', null);
    await expectFormula("month(true)", { error: "type" });
  });

  test("day 取出日，空和坏值分开", async () => {
    await expectFormula('day("2026-01-15")', 15);
    await expectFormula('day(prop("空数"))', null);
    await expectFormula("day(1)", { error: "type" });
  });

  test("prop 读到本库的数字、文字、日期、复选框和空", async () => {
    await writeCell(USER_A, database.id, sample.id, numberId, 5);
    await expectFormula('prop("数字")', 5);
    await expectFormula('prop("空数")', null);
    await expectFormula('prop("文本")', "你好");
    await expectFormula('prop("日期")', "2026-01-15");
    await expectFormula('prop("复选")', false);
    await writeCell(USER_A, database.id, sample.id, numberId, 0);
    await expectFormula('empty(prop("数字"))', false);
  });

  test("运算符各算一次", async () => {
    await expectFormula("1 + 2", 3);
    await expectFormula("5 - 2", 3);
    await expectFormula("2 * 3", 6);
    await expectFormula("8 / 2", 4);
    await expectFormula("1 / 0", { error: "divide" });
    await expectFormula('1 + prop("空数")', null);
    await expectFormula('"a" + "b"', { error: "type" });
    await expectFormula("1 == 1", true);
    await expectFormula("1 != 2", true);
    await expectFormula('prop("空数") == prop("空数")', true);
    await expectFormula('prop("空数") == 0', false);
    await expectFormula('1 == "1"', { error: "type" });
    await expectFormula("2 > 1", true);
    await expectFormula("2 >= 2", true);
    await expectFormula("1 < 2", true);
    await expectFormula("2 <= 1", false);
    await expectFormula('"b" > "a"', true);
    await expectFormula('formatDate("2026-01-02") > formatDate("2026-01-01")', true);
    await expectFormula('prop("空数") > 1', false);
    await expectFormula('1 > "a"', { error: "type" });
    await expectFormula("true && false", false);
    await expectFormula("false && (1 / 0)", false);
    await expectFormula("true || false", true);
    await expectFormula("true || (1 / 0)", true);
    await expectFormula('true && prop("空数")', null);
    await expectFormula("!false", true);
    await expectFormula('!prop("空数")', null);
    await expectFormula("!1", { error: "type" });
    await expectFormula("-3", -3);
    await expectFormula('-prop("空数")', null);
    await expectFormula('-"a"', { error: "type" });
  });

  test("语法错误保存失败，旧公式还在，下一次读取没有堆栈", async () => {
    const reset = await setFormula("1");
    assert.equal(reset.status, 200, reset.text);
    const broken = await setFormula("1 +");
    assertError(broken, 400, "VALIDATION_ERROR", "Invalid formula");
    const huge = await setFormula(`"${"a".repeat(501)}"`);
    assertError(huge, 400, "VALIDATION_ERROR", "Invalid formula");
    const stored = (await databaseOf(USER_A, database.id)).properties.find((item) => item.id === formula.id);
    assert.equal(stored.formula.source, "1");
    const listed = await send(USER_A, `/api/databases/${database.id}/rows`);
    assert.equal(listed.status, 200, listed.text);
    assert.equal(listed.text.includes("stack"), false);
    assert.equal(listed.text.includes("D1_ERROR"), false);
    assert.equal(body(listed).rows.find((item) => item.id === sample.id).cells[formula.id], 1);
  });

  test("公式正文里的 DROP 和 constructor 不会弄坏这一行", async () => {
    await expectFormula('concat("DROP TABLE pages", " constructor")', "DROP TABLE pages constructor");
    const listed = await send(USER_A, `/api/databases/${database.id}/rows`);
    assert.equal(listed.status, 200, listed.text);
    assert.equal(body(listed).rows.some((item) => item.id === sample.id), true);
    await expectFormula("1 / 0", { error: "divide" });
    await expectFormula("1 + 1", 2);
  });

  test("两个公式互相引用时连上环的那一次是 Cycle", async () => {
    const host = await createPage(USER_A, { title: "互引页" });
    const local = await createDatabase(USER_A, host.id);
    const left = await addProperty(USER_A, local.id, { name: "甲", type: "formula", formula: { source: "1" } });
    const right = await addProperty(USER_A, local.id, { name: "乙", type: "formula", formula: { source: "1" } });
    const linked = await send(USER_A, `/api/databases/${local.id}/properties/${left.id}`, {
      method: "PATCH",
      body: JSON.stringify({ formula: { source: 'prop("乙")' } }),
    });
    assert.equal(linked.status, 200, linked.text);
    const cycle = await send(USER_A, `/api/databases/${local.id}/properties/${right.id}`, {
      method: "PATCH",
      body: JSON.stringify({ formula: { source: 'prop("甲")' } }),
    });
    assertError(cycle, 400, "VALIDATION_ERROR", "Cycle");
    const properties = (await databaseOf(USER_A, local.id)).properties;
    assert.equal(properties.find((item) => item.id === left.id).formula.source.includes("乙"), true);
    assert.equal(properties.find((item) => item.id === right.id).formula.source, "1");
    const listed = await send(USER_A, `/api/databases/${local.id}/rows`);
    assert.equal(listed.status, 200, listed.text);
  });

  test("公式引用自己是 Cycle，列不会被建出来", async () => {
    const host = await createPage(USER_A, { title: "自环页" });
    const local = await createDatabase(USER_A, host.id);
    const created = await send(USER_A, `/api/databases/${local.id}/properties`, {
      method: "POST",
      body: JSON.stringify({ name: "环", type: "formula", formula: { source: 'prop("环")' } }),
    });
    assertError(created, 400, "VALIDATION_ERROR", "Cycle");
    const properties = (await databaseOf(USER_A, local.id)).properties;
    assert.equal(properties.some((item) => item.name === "环"), false);
    const listed = await send(USER_A, `/api/databases/${local.id}/rows`);
    assert.equal(listed.status, 200, listed.text);
  });

  test("两个库的汇总互相指向时连上环的那一次是 Cycle", async () => {
    const hostA = await createPage(USER_A, { title: "汇总甲" });
    const hostB = await createPage(USER_A, { title: "汇总乙" });
    const left = await createDatabase(USER_A, hostA.id);
    const right = await createDatabase(USER_A, hostB.id);
    const toRight = await addProperty(USER_A, left.id, {
      name: "去乙",
      type: "relation",
      relation: { targetDatabaseId: right.id, twoWay: false },
    });
    const toLeft = await addProperty(USER_A, right.id, {
      name: "去甲",
      type: "relation",
      relation: { targetDatabaseId: left.id, twoWay: false },
    });
    const formulaA = await addProperty(USER_A, left.id, { name: "甲", type: "formula", formula: { source: "1" } });
    const formulaB = await addProperty(USER_A, right.id, { name: "乙", type: "formula", formula: { source: "1" } });
    await addProperty(USER_A, left.id, {
      name: "汇甲",
      type: "rollup",
      rollup: { relationPropertyId: toRight.id, targetPropertyId: formulaB.id, fn: "sum" },
    });
    const rollB = await addProperty(USER_A, right.id, {
      name: "汇乙",
      type: "rollup",
      rollup: { relationPropertyId: toLeft.id, targetPropertyId: formulaA.id, fn: "sum" },
    });
    const rollA = (await databaseOf(USER_A, left.id)).properties.find((item) => item.name === "汇甲");
    const cycle = await send(USER_A, `/api/databases/${left.id}/properties/${rollA.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        rollup: { relationPropertyId: toRight.id, targetPropertyId: rollB.id, fn: "sum" },
      }),
    });
    assert.equal(cycle.status, 200, cycle.text);
    const closing = await send(USER_A, `/api/databases/${right.id}/properties/${rollB.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        rollup: { relationPropertyId: toLeft.id, targetPropertyId: rollA.id, fn: "sum" },
      }),
    });
    assertError(closing, 400, "VALIDATION_ERROR", "Cycle");
    const kept = (await databaseOf(USER_A, right.id)).properties.find((item) => item.id === rollB.id);
    assert.equal(kept.rollup.targetPropertyId, formulaA.id);
    const listed = await send(USER_A, `/api/databases/${right.id}/rows`);
    assert.equal(listed.status, 200, listed.text);
  });

  test("改名以后公式仍按原来的列计算", async () => {
    const host = await createPage(USER_A, { title: "改名页" });
    const local = await createDatabase(USER_A, host.id);
    const number = await addProperty(USER_A, local.id, { name: "数字", type: "number" });
    const computed = await addProperty(USER_A, local.id, {
      name: "公式",
      type: "formula",
      formula: { source: 'prop("数字") + 1' },
    });
    const row = await addRow(USER_A, local.id, "一行");
    await writeCell(USER_A, local.id, row.id, number.id, 5);
    const renamed = await send(USER_A, `/api/databases/${local.id}/properties/${number.id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "分数" }),
    });
    assert.equal(renamed.status, 200, renamed.text);
    const detail = await databaseOf(USER_A, local.id);
    const source = detail.properties.find((item) => item.id === computed.id).formula.source;
    assert.equal(source.includes("分数"), true);
    assert.equal(source.includes("数字"), false);
    const listed = await send(USER_A, `/api/databases/${local.id}/rows`);
    assert.equal(listed.status, 200, listed.text);
    assert.equal(body(listed).rows.find((item) => item.id === row.id).cells[computed.id], 6);
  });

  test("引用另一条公式时先算被引用的那条", async () => {
    const upper = await addProperty(USER_A, database.id, {
      name: "甲",
      type: "formula",
      formula: { source: 'prop("数字")' },
    });
    await writeCell(USER_A, database.id, sample.id, numberId, 5);
    await expectFormula('prop("甲") + 1', 6);
    const broken = await send(USER_A, `/api/databases/${database.id}/properties/${upper.id}`, {
      method: "PATCH",
      body: JSON.stringify({ formula: { source: "1 / 0" } }),
    });
    assert.equal(broken.status, 200, broken.text);
    await expectFormula('prop("甲")', { error: "divide" });
  });

  test("不存在的列和同名列保存失败，删掉的列读出来是 missing", async () => {
    const reset = await setFormula("1");
    assert.equal(reset.status, 200, reset.text);
    const missingName = await setFormula('prop("不存在")');
    assertError(missingName, 400, "VALIDATION_ERROR", "Invalid formula");
    await addProperty(USER_A, database.id, { name: "重复", type: "text" });
    await addProperty(USER_A, database.id, { name: "重复", type: "text" });
    const duplicate = await setFormula('prop("重复")');
    assertError(duplicate, 400, "VALIDATION_ERROR", "Invalid formula");
    assert.equal((await databaseOf(USER_A, database.id)).properties.find((item) => item.id === formula.id).formula.source, "1");
    const temporary = await addProperty(USER_A, database.id, { name: "临时", type: "text" });
    const linked = await setFormula('prop("临时")');
    assert.equal(linked.status, 200, linked.text);
    await writeCell(USER_A, database.id, sample.id, temporary.id, "在");
    assert.equal(await readFormula(), "在");
    const removed = await send(USER_A, `/api/databases/${database.id}/properties/${temporary.id}`, { method: "DELETE" });
    assert.equal(removed.status, 200, removed.text);
    assert.deepEqual(await readFormula(), { error: "missing" });
  });

  test("括号、一元运算和小数按写下来的式子计算", async () => {
    await expectFormula("(1 + 2) * 3", 9);
    const kept = (await databaseOf(USER_A, database.id)).properties.find((item) => item.id === formula.id);
    assert.equal(kept.formula.source, "(1 + 2) * 3");
    await expectFormula("-(1 + 2)", -3);
    await expectFormula("!(1 == 1)", false);
    await expectFormula("0.0000001", 0.0000001);
    await expectFormula("1000000000000000000000", 1e21);
  });

  test("很多短名字换成 id 以后仍然算出拼接结果", async () => {
    const host = await createPage(USER_A, { title: "长公式" });
    const local = await createDatabase(USER_A, host.id);
    const column = await addProperty(USER_A, local.id, { name: "a", type: "number" });
    const source = `concat(${Array.from({ length: 31 }, () => 'prop("a")').join(",")})`;
    const computed = await addProperty(USER_A, local.id, {
      name: "公式",
      type: "formula",
      formula: { source },
    });
    const row = await addRow(USER_A, local.id, "一行");
    await writeCell(USER_A, local.id, row.id, column.id, 1);
    const listed = await send(USER_A, `/api/databases/${local.id}/rows`);
    assert.equal(listed.status, 200, listed.text);
    assert.equal(body(listed).rows.find((item) => item.id === row.id).cells[computed.id], "1".repeat(31));
    const shown = (await databaseOf(USER_A, local.id)).properties.find((item) => item.id === computed.id);
    assert.equal(shown.formula.source, source);
  });

  test("公式格子不能写入", async () => {
    await expectFormula("2 + 2", 4);
    const denied = await send(USER_A, `/api/databases/${database.id}/rows/${sample.id}/cells`, {
      method: "PUT",
      body: JSON.stringify({ propertyId: formula.id, value: 1 }),
    });
    assertError(denied, 400, "VALIDATION_ERROR", "Property is read-only");
    assert.equal(await readFormula(), 4);
  });

  test("200 行的公式等于数字加一，并且在时限内读完", async (t) => {
    async function sheet(title, withFormula) {
      const host = await createPage(USER_A, { title });
      const local = await createDatabase(USER_A, host.id);
      const number = await addProperty(USER_A, local.id, { name: "数字", type: "number" });
      const computed = withFormula
        ? await addProperty(USER_A, local.id, {
            name: "公式",
            type: "formula",
            formula: { source: 'prop("数字") + 1' },
          })
        : null;
      const rows = [];
      for (let index = 0; index < 200; index += 1) {
        const row = await addRow(USER_A, local.id, `行${index}`);
        await writeCell(USER_A, local.id, row.id, number.id, index);
        rows.push(row.id);
      }
      return { id: local.id, numberId: number.id, formulaId: computed ? computed.id : null, rows };
    }

    const plain = await sheet("纯数字", false);
    const computed = await sheet("带公式", true);
    const plainRead = await allRows(plain.id);
    const formulaRead = await allRows(computed.id);
    t.diagnostic(`plain ${plainRead.ms.toFixed(1)} ms`);
    t.diagnostic(`formula ${formulaRead.ms.toFixed(1)} ms`);
    assert.equal(plainRead.rows.length, 200);
    assert.equal(formulaRead.rows.length, 200);
    assert.equal(plainRead.rows[0].cells[plain.numberId], 0);
    assert.equal(plainRead.rows[199].cells[plain.numberId], 199);
    const values = new Map(formulaRead.rows.map((row) => [row.cells[computed.numberId], row.cells[computed.formulaId]]));
    for (let index = 0; index < 200; index += 1) {
      assert.equal(values.get(index), index + 1);
    }
    assert.equal(formulaRead.rows[0].cells[computed.numberId], 0);
    assert.equal(formulaRead.rows[0].cells[computed.formulaId], 1);
    assert.equal(formulaRead.rows[199].cells[computed.numberId], 199);
    assert.equal(formulaRead.rows[199].cells[computed.formulaId], 200);
    const limit = plainRead.ms > 1000 ? plainRead.ms + 1000 : 2000;
    assert.ok(formulaRead.ms <= limit);
  });
});

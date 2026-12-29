import { queryLocalSql } from "../scripts/local-sql.mjs";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { launchBrowser } from "../scripts/browser.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

let server;
let browser;

async function until(check, message, ms = 12000) {
  const deadline = performance.now() + ms;
  let last = null;
  while (performance.now() < deadline) {
    try {
      if (await check()) {
        return;
      }
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(last ? `${message}: ${last}` : message);
}

async function api(path, options = {}) {
  const response = await fetch(`${server.origin}${path}`, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers ?? {}) },
  });
  const text = await response.text();
  let body = null;
  if (text) {
    body = JSON.parse(text);
  }
  return { status: response.status, text, body };
}

async function createPage(title) {
  const result = await api("/api/pages", {
    method: "POST",
    body: JSON.stringify({ title, icon: null, parentId: null }),
  });
  assert.equal(result.status, 201, result.text);
  return result.body;
}

async function createDatabase(pageId, placement) {
  const result = await api("/api/databases", {
    method: "POST",
    body: JSON.stringify({ pageId, placement }),
  });
  assert.equal(result.status, 201, result.text);
  return result.body;
}

async function addProperty(databaseId, input) {
  const result = await api(`/api/databases/${databaseId}/properties`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  assert.equal(result.status, 201, result.text);
  return result.body;
}

async function addRow(databaseId, title) {
  const result = await api(`/api/databases/${databaseId}/rows`, {
    method: "POST",
    body: JSON.stringify({ title }),
  });
  assert.equal(result.status, 201, result.text);
  return result.body;
}

async function writeCell(databaseId, pageId, propertyId, value) {
  const result = await api(`/api/databases/${databaseId}/rows/${pageId}/cells`, {
    method: "PUT",
    body: JSON.stringify({ propertyId, value }),
  });
  assert.equal(result.status, 200, result.text);
  return result.body;
}

async function putView(databaseId, config) {
  const result = await api(`/api/databases/${databaseId}/view`, {
    method: "PUT",
    body: JSON.stringify(config),
  });
  assert.equal(result.status, 200, result.text);
  return result.body;
}

async function putBlocks(pageId, upserts) {
  const result = await api(`/api/pages/${pageId}/blocks`, {
    method: "PUT",
    body: JSON.stringify({ upserts, deletes: [] }),
  });
  assert.equal(result.status, 200, result.text);
  return result.body;
}

async function databaseOf(databaseId) {
  const result = await api(`/api/databases/${databaseId}`);
  assert.equal(result.status, 200, result.text);
  return result.body;
}

async function rowsOf(databaseId) {
  const result = await api(`/api/databases/${databaseId}/rows?pageSize=50`);
  assert.equal(result.status, 200, result.text);
  return result.body.rows;
}

async function uploadReady(name, type, bytes) {
  const reserved = await api("/api/files", {
    method: "POST",
    body: JSON.stringify({ name, contentType: type, byteCount: bytes.length }),
  });
  assert.equal(reserved.status, 201, reserved.text);
  const put = await fetch(`${server.origin}${reserved.body.uploadPath}`, { method: "PUT", body: bytes });
  assert.equal(put.status, 200, await put.text());
  return reserved.body.id;
}

function stamp(day) {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${String(day).padStart(2, "0")}`;
}

function monthHeading() {
  const now = new Date();
  return `${now.getFullYear()}年${now.getMonth() + 1}月`;
}

async function openLibrary(page, id) {
  await page.goto(`${server.origin}/#/library/${encodeURIComponent(id)}`);
  await page.locator("main").waitFor();
}

async function retargetDatabaseBlock(page, databaseId) {
  await page.evaluate((id) => {
    const root = document.querySelector(".db-embed");
    const key = root && Object.keys(root).find((name) => name.startsWith("__reactFiber$"));
    if (!root || !key) {
      throw new Error("没有内嵌数据库");
    }
    const stack = [root[key]];
    let up = root[key];
    while (up) {
      stack.push(up);
      up = up.return;
    }
    const seen = new Set();
    while (stack.length) {
      const current = stack.pop();
      if (!current || seen.has(current)) {
        continue;
      }
      seen.add(current);
      const props = current.memoizedProps;
      if (props && props.editor && props.block && props.block.type === "databaseBlock") {
        props.editor.updateBlock(props.block.id, { type: "databaseBlock", props: { databaseId: id } });
        return;
      }
      if (current.child) {
        stack.push(current.child);
      }
      if (current.sibling) {
        stack.push(current.sibling);
      }
    }
    throw new Error("没有数据库块");
  }, databaseId);
}

async function keysBeforeNextTask(page, codes) {
  await page.evaluate(async (steps) => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement)) {
      throw new Error("没有焦点");
    }
    active.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true, cancelable: true }));
    await Promise.resolve();
    for (const code of steps) {
      document.dispatchEvent(new KeyboardEvent("keydown", { code, key: code, bubbles: true, cancelable: true }));
    }
    document.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true, cancelable: true }));
  }, codes);
}

async function dragKey(page, title, key, placed) {
  const handle = page.getByRole("button", { name: `拖动${title}` });
  await handle.focus();
  await page.keyboard.press("Space");
  await page.locator(".db-live").getByText("已拿起").waitFor();
  await page.waitForTimeout(80);
  await page.keyboard.press(key);
  await page.waitForTimeout(80);
  await page.keyboard.press("Space");
  await page.locator(".db-live").getByText(placed).waitFor();
}

before(async () => {
  server = await startLocalWorker();
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await server?.stop();
});

test("看板里用键盘把卡片拖到另一列，表格和刷新后都是新状态", async () => {
  const created = await createPage("看板拖拽");
  const database = await createDatabase(created.id, "page");
  const status = await addProperty(database.id, {
    name: "状态",
    type: "status",
    options: [
      { name: "待办", group: "todo" },
      { name: "完成", group: "done" },
    ],
  });
  const row = await addRow(database.id, "甲");
  await writeCell(database.id, row.id, status.id, status.options[0].id);
  await putView(database.id, {
    filters: [],
    sorts: [],
    type: "board",
    groupPropertyId: status.id,
    coverPropertyId: null,
    datePropertyId: null,
    filter: null,
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("button", { name: "看板", pressed: true }).waitFor();
    await page.getByRole("region", { name: "待办" }).getByRole("link", { name: "甲", exact: true }).waitFor();
    await dragKey(page, "甲", "ArrowRight", "已放到完成");
    await page.getByRole("region", { name: "完成" }).getByRole("link", { name: "甲", exact: true }).waitFor();
    await page.getByRole("button", { name: "表格" }).click();
    await until(async () => (await page.getByRole("button", { name: "状态 甲" }).innerText()).includes("完成"), "表格里是完成");
    await page.reload();
    await page.getByRole("button", { name: "表格", pressed: true }).waitFor();
    await until(async () => (await page.getByRole("button", { name: "状态 甲" }).innerText()).includes("完成"), "刷新后表格仍是完成");
    const rows = await rowsOf(database.id);
    assert.equal(rows.find((item) => item.id === row.id).cells[status.id], status.options[1].id);
  } finally {
    await page.close();
  }
});

test("看板里点分组按钮改状态，表格里跟着变", async () => {
  const created = await createPage("看板点选");
  const database = await createDatabase(created.id, "page");
  const status = await addProperty(database.id, {
    name: "状态",
    type: "status",
    options: [
      { name: "待办", group: "todo" },
      { name: "完成", group: "done" },
    ],
  });
  const row = await addRow(database.id, "乙");
  await writeCell(database.id, row.id, status.id, status.options[0].id);
  await putView(database.id, {
    filters: [],
    sorts: [],
    type: "board",
    groupPropertyId: status.id,
    coverPropertyId: null,
    datePropertyId: null,
    filter: null,
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("button", { name: "乙的状态" }).click();
    const dialog = page.getByRole("dialog", { name: "状态" });
    await dialog.locator("label").filter({ hasText: "完成" }).locator("input").check();
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    await page.getByRole("region", { name: "完成" }).getByRole("link", { name: "乙", exact: true }).waitFor();
    await page.getByRole("button", { name: "表格" }).click();
    await until(async () => (await page.getByRole("button", { name: "状态 乙" }).innerText()).includes("完成"), "点选后表格是完成");
    const rows = await rowsOf(database.id);
    assert.equal(rows.find((item) => item.id === row.id).cells[status.id], status.options[1].id);
  } finally {
    await page.close();
  }
});

test("列表选了分组后，键盘把一行拖到另一组，表格里是新状态", async () => {
  const created = await createPage("列表拖拽");
  const database = await createDatabase(created.id, "page");
  const status = await addProperty(database.id, {
    name: "状态",
    type: "status",
    options: [
      { name: "待办", group: "todo" },
      { name: "完成", group: "done" },
    ],
  });
  const row = await addRow(database.id, "甲");
  await writeCell(database.id, row.id, status.id, status.options[0].id);
  await putView(database.id, {
    filters: [],
    sorts: [],
    type: "list",
    groupPropertyId: status.id,
    coverPropertyId: null,
    datePropertyId: null,
    filter: null,
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("button", { name: "列表", pressed: true }).waitFor();
    await page.getByRole("region", { name: "待办" }).getByRole("link", { name: "甲", exact: true }).waitFor();
    await dragKey(page, "甲", "ArrowDown", "已放到完成");
    await page.getByRole("region", { name: "完成" }).getByRole("link", { name: "甲", exact: true }).waitFor();
    await page.getByRole("button", { name: "表格" }).click();
    await until(async () => (await page.getByRole("button", { name: "状态 甲" }).innerText()).includes("完成"), "列表拖完表格是完成");
    const rows = await rowsOf(database.id);
    assert.equal(rows.find((item) => item.id === row.id).cells[status.id], status.options[1].id);
  } finally {
    await page.close();
  }
});

test("画廊选了分组后，键盘把一张卡拖到另一组，表格里是新状态", async () => {
  const created = await createPage("画廊拖拽");
  const database = await createDatabase(created.id, "page");
  const status = await addProperty(database.id, {
    name: "状态",
    type: "status",
    options: [
      { name: "待办", group: "todo" },
      { name: "完成", group: "done" },
    ],
  });
  const row = await addRow(database.id, "甲");
  await writeCell(database.id, row.id, status.id, status.options[0].id);
  await putView(database.id, {
    filters: [],
    sorts: [],
    type: "gallery",
    groupPropertyId: status.id,
    coverPropertyId: null,
    datePropertyId: null,
    filter: null,
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("button", { name: "画廊", pressed: true }).waitFor();
    await page.getByRole("region", { name: "待办" }).getByRole("link", { name: "甲", exact: true }).waitFor();
    await dragKey(page, "甲", "ArrowDown", "已放到完成");
    await page.getByRole("region", { name: "完成" }).getByRole("link", { name: "甲", exact: true }).waitFor();
    await page.getByRole("button", { name: "表格" }).click();
    await until(async () => (await page.getByRole("button", { name: "状态 甲" }).innerText()).includes("完成"), "画廊拖完表格是完成");
    const rows = await rowsOf(database.id);
    assert.equal(rows.find((item) => item.id === row.id).cells[status.id], status.options[1].id);
  } finally {
    await page.close();
  }
});

test("日历里用键盘把卡片拖到另一天，表格和刷新后都是新日期", async () => {
  const created = await createPage("日历拖拽");
  const database = await createDatabase(created.id, "page");
  const date = await addProperty(database.id, { name: "日期", type: "date" });
  const row = await addRow(database.id, "甲");
  const from = stamp(5);
  const to = stamp(6);
  await writeCell(database.id, row.id, date.id, from);
  await putView(database.id, {
    filters: [],
    sorts: [],
    type: "calendar",
    groupPropertyId: null,
    coverPropertyId: null,
    datePropertyId: date.id,
    filter: null,
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("button", { name: "日历", pressed: true }).waitFor();
    await page.getByText(monthHeading(), { exact: true }).waitFor();
    await page.getByRole("region", { name: from }).getByRole("link", { name: "甲", exact: true }).waitFor();
    await dragKey(page, "甲", "ArrowRight", `已放到${to}`);
    await page.getByRole("region", { name: to }).getByRole("link", { name: "甲", exact: true }).waitFor();
    await page.getByRole("button", { name: "上一月" }).click();
    await page.getByText(monthHeading(), { exact: true }).waitFor({ state: "hidden" });
    await page.reload();
    await page.getByRole("button", { name: "日历", pressed: true }).waitFor();
    await page.getByText(monthHeading(), { exact: true }).waitFor();
    await page.getByRole("region", { name: to }).getByRole("link", { name: "甲", exact: true }).waitFor();
    await page.getByRole("button", { name: "表格" }).click();
    await until(async () => (await page.getByRole("button", { name: "日期 甲" }).innerText()).includes(to), "表格里是新日期");
    const rows = await rowsOf(database.id);
    assert.equal(rows.find((item) => item.id === row.id).cells[date.id], to);
  } finally {
    await page.close();
  }
});

test("日历里改日期输入，表格里跟着变", async () => {
  const created = await createPage("日历输入");
  const database = await createDatabase(created.id, "page");
  const date = await addProperty(database.id, { name: "日期", type: "date" });
  const row = await addRow(database.id, "乙");
  const from = stamp(5);
  const next = stamp(8);
  await writeCell(database.id, row.id, date.id, from);
  await putView(database.id, {
    filters: [],
    sorts: [],
    type: "calendar",
    groupPropertyId: null,
    coverPropertyId: null,
    datePropertyId: date.id,
    filter: null,
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("button", { name: "改乙的日期" }).click();
    await page.getByRole("textbox", { name: "乙的日期", exact: true }).fill(next);
    await page.getByRole("region", { name: next }).getByRole("link", { name: "乙", exact: true }).waitFor();
    await page.getByRole("button", { name: "表格" }).click();
    await until(async () => (await page.getByRole("button", { name: "日期 乙" }).innerText()).includes(next), "输入后表格是新日期");
    const rows = await rowsOf(database.id);
    assert.equal(rows.find((item) => item.id === row.id).cells[date.id], next);
  } finally {
    await page.close();
  }
});

test("单列超过 200 张时，刚拖进去的卡片还在这一列", async () => {
  const created = await createPage("看板窗口");
  const database = await createDatabase(created.id, "page");
  const status = await addProperty(database.id, {
    name: "状态",
    type: "status",
    options: [
      { name: "待办", group: "todo" },
      { name: "其他", group: "doing" },
    ],
  });
  const titles = [];
  for (let index = 0; index < 200; index += 1) {
    const title = `行${String(index).padStart(3, "0")}`;
    titles.push(title);
    const row = await addRow(database.id, title);
    await writeCell(database.id, row.id, status.id, status.options[0].id);
  }
  const extra = await addRow(database.id, "外来");
  await writeCell(database.id, extra.id, status.id, status.options[1].id);
  await putView(database.id, {
    filters: [],
    sorts: [],
    type: "board",
    groupPropertyId: status.id,
    coverPropertyId: null,
    datePropertyId: null,
    filter: null,
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultNavigationTimeout(60_000);
  try {
    await openLibrary(page, created.id);
    await page.getByRole("region", { name: "其他" }).getByRole("link", { name: "外来", exact: true }).waitFor();
    const handle = page.getByRole("button", { name: "拖动外来" });
    await handle.focus();
    await page.keyboard.press("Space");
    await page.locator(".db-live").getByText("已拿起").waitFor();
    await page.keyboard.press("ArrowLeft");
    await page.waitForTimeout(40);
    await page.keyboard.press("Space");
    await page.locator(".db-live").getByText("已放到待办").waitFor();
    const column = page.getByRole("region", { name: "待办" });
    await column.getByText("201", { exact: true }).waitFor();
    const landed = column.getByRole("link", { name: "外来", exact: true });
    await landed.waitFor({ state: "attached" });
    await landed.scrollIntoViewIfNeeded();
    await landed.waitFor();
    const kept = column.getByRole("link", { name: "行199", exact: true });
    await kept.scrollIntoViewIfNeeded();
    await kept.waitFor();
    assert.equal(await page.getByRole("link", { name: "外来", exact: true }).count(), 1);
  } finally {
    await page.close();
  }
});

test("方向键把卡片送到屏幕外的列和日期时，值会跟着变", async () => {
  const created = await createPage("越界方向键");
  const database = await createDatabase(created.id, "page");
  const names = ["甲", "乙", "丙", "丁", "戊", "己", "庚", "辛"];
  const status = await addProperty(database.id, {
    name: "状态",
    type: "status",
    options: names.map((name) => ({ name, group: "todo" })),
  });
  const row = await addRow(database.id, "远");
  await writeCell(database.id, row.id, status.id, status.options[0].id);
  await putView(database.id, {
    filters: [],
    sorts: [],
    type: "board",
    groupPropertyId: status.id,
    coverPropertyId: null,
    datePropertyId: null,
    filter: null,
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("region", { name: "甲" }).getByRole("link", { name: "远", exact: true }).waitFor();
    const handle = page.getByRole("button", { name: "拖动远" });
    await handle.focus();
    await page.keyboard.press("Space");
    await page.locator(".db-live").getByText("已拿起").waitFor();
    for (let step = 0; step < 7; step += 1) {
      await page.keyboard.press("ArrowRight");
      await page.waitForTimeout(40);
    }
    await page.keyboard.press("Space");
    await until(async () => {
      const live = await page.locator(".db-live").evaluate((node) => node.textContent ?? "");
      if (!live.includes("已放到辛")) {
        throw new Error(live);
      }
      return true;
    }, "放到辛");
    await page.getByRole("button", { name: "表格" }).click();
    await until(async () => (await page.getByRole("button", { name: "状态 远" }).innerText()).includes("辛"), "表格里是辛");
  } finally {
    await page.close();
  }
});

test("方向键把卡片送到屏幕外的日期时，表格里是新日期", async () => {
  const created = await createPage("越界日期");
  const database = await createDatabase(created.id, "page");
  const date = await addProperty(database.id, { name: "日期", type: "date" });
  const row = await addRow(database.id, "甲");
  const from = stamp(2);
  const next = stamp(16);
  await writeCell(database.id, row.id, date.id, from);
  await putView(database.id, {
    filters: [],
    sorts: [],
    type: "calendar",
    groupPropertyId: null,
    coverPropertyId: null,
    datePropertyId: date.id,
    filter: null,
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 360 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("region", { name: from }).getByRole("link", { name: "甲", exact: true }).waitFor();
    const handle = page.getByRole("button", { name: "拖动甲" });
    await handle.focus();
    await page.keyboard.press("Space");
    await page.locator(".db-live").getByText("已拿起").waitFor();
    await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(40);
    await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(40);
    await page.keyboard.press("Space");
    await until(async () => {
      const live = await page.locator(".db-live").evaluate((node) => node.textContent ?? "");
      if (!live.includes(`已放到${next}`)) {
        throw new Error(live);
      }
      return true;
    }, "放到日期");
    await page.getByRole("button", { name: "表格" }).click();
    await until(async () => (await page.getByRole("button", { name: "日期 甲" }).innerText()).includes(next), "表格里是两周后");
  } finally {
    await page.close();
  }
});

test("拿起后马上连按方向键，屏幕外的列和日期也每次走一格", async () => {
  const created = await createPage("连按方向键");
  const database = await createDatabase(created.id, "page");
  const names = ["甲", "乙", "丙", "丁", "戊", "己", "庚", "辛"];
  const status = await addProperty(database.id, {
    name: "状态",
    type: "status",
    options: names.map((name) => ({ name, group: "todo" })),
  });
  const row = await addRow(database.id, "远");
  await writeCell(database.id, row.id, status.id, status.options[0].id);
  await putView(database.id, {
    filters: [],
    sorts: [],
    type: "board",
    groupPropertyId: status.id,
    coverPropertyId: null,
    datePropertyId: null,
    filter: null,
  });
  const board = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(board, created.id);
    await board.getByRole("region", { name: "甲" }).getByRole("link", { name: "远", exact: true }).waitFor();
    await board.getByRole("button", { name: "拖动远" }).focus();
    await keysBeforeNextTask(board, Array.from({ length: 7 }, () => "ArrowRight"));
    await until(async () => {
      const live = await board.locator(".db-live").evaluate((node) => node.textContent ?? "");
      if (!live.includes("已放到辛")) {
        throw new Error(live);
      }
      return true;
    }, "连按放到辛");
    await board.getByRole("button", { name: "表格" }).click();
    await until(async () => (await board.getByRole("button", { name: "状态 远" }).innerText()).includes("辛"), "连按后表格是辛");
  } finally {
    await board.close();
  }

  const dated = await createPage("连按日期");
  const calendarDb = await createDatabase(dated.id, "page");
  const date = await addProperty(calendarDb.id, { name: "日期", type: "date" });
  const card = await addRow(calendarDb.id, "甲");
  const from = stamp(2);
  const next = stamp(16);
  await writeCell(calendarDb.id, card.id, date.id, from);
  await putView(calendarDb.id, {
    filters: [],
    sorts: [],
    type: "calendar",
    groupPropertyId: null,
    coverPropertyId: null,
    datePropertyId: date.id,
    filter: null,
  });
  const calendar = await browser.newPage({ viewport: { width: 1280, height: 360 } });
  try {
    await openLibrary(calendar, dated.id);
    await calendar.getByRole("region", { name: from }).getByRole("link", { name: "甲", exact: true }).waitFor();
    await calendar.getByRole("button", { name: "拖动甲" }).focus();
    await keysBeforeNextTask(calendar, ["ArrowDown", "ArrowDown"]);
    await until(async () => {
      const live = await calendar.locator(".db-live").evaluate((node) => node.textContent ?? "");
      if (!live.includes(`已放到${next}`)) {
        throw new Error(live);
      }
      return true;
    }, "连按放到日期");
    await calendar.getByRole("button", { name: "表格" }).click();
    await until(async () => (await calendar.getByRole("button", { name: "日期 甲" }).innerText()).includes(next), "连按后表格是两周后");
  } finally {
    await calendar.close();
  }
});

test("月历预算用尽后，拖到后面某一天的卡片仍然显示", async () => {
  const created = await createPage("日历窗口");
  const database = await createDatabase(created.id, "page");
  const date = await addProperty(database.id, { name: "日期", type: "date" });
  const day = stamp(1);
  const later = stamp(20);
  for (let index = 0; index < 200; index += 1) {
    const row = await addRow(database.id, `日${String(index).padStart(3, "0")}`);
    await writeCell(database.id, row.id, date.id, day);
  }
  const extra = await addRow(database.id, "后补");
  await putView(database.id, {
    filters: [],
    sorts: [],
    type: "calendar",
    groupPropertyId: null,
    coverPropertyId: null,
    datePropertyId: date.id,
    filter: null,
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultNavigationTimeout(60_000);
  try {
    await openLibrary(page, created.id);
    await page.getByRole("region", { name: "未定日期" }).getByRole("link", { name: "后补", exact: true }).waitFor();
    const handle = page.getByRole("button", { name: "拖动后补" });
    await handle.focus();
    await page.keyboard.press("Space");
    await page.locator(".db-live").getByText("已拿起").waitFor();
    await page.keyboard.press("ArrowUp");
    await page.waitForTimeout(40);
    await page.keyboard.press("Space");
    await page.locator(".db-live").getByText(/已放到\d{4}-\d{2}-\d{2}/).waitFor();
    const live = await page.locator(".db-live").innerText();
    const placed = live.match(/已放到(\d{4}-\d{2}-\d{2})/);
    assert.ok(placed, live);
    const landed = page.getByRole("region", { name: placed[1] }).getByRole("link", { name: "后补", exact: true });
    await landed.waitFor({ state: "attached" });
    await landed.scrollIntoViewIfNeeded();
    await landed.waitFor();
  } finally {
    await page.close();
  }
});

test("三层筛选保存后，刷新对话框和行都还在", async () => {
  const created = await createPage("三层筛选");
  const database = await createDatabase(created.id, "page");
  const number = await addProperty(database.id, { name: "数量", type: "number" });
  const small = await addRow(database.id, "小");
  const middle = await addRow(database.id, "中");
  const large = await addRow(database.id, "大");
  await writeCell(database.id, small.id, number.id, 1);
  await writeCell(database.id, middle.id, number.id, 5);
  await writeCell(database.id, large.id, number.id, 9);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.locator(".db-block").getByRole("link", { name: "小", exact: true }).waitFor();
    await page.getByRole("button", { name: "筛选", exact: true }).click();
    await page.getByRole("menuitem", { name: "高级筛选", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "高级筛选" });
    await dialog.getByText("可以把条件分组。组与组之间选满足全部，或满足任一。").waitFor();
    const saveButton = dialog.getByRole("button", { name: "保存", exact: true });
    const cancelButton = dialog.getByRole("button", { name: "取消", exact: true });
    const addGroup = dialog.getByRole("button", { name: "添加一组", exact: true });
    const paints = await Promise.all([saveButton, cancelButton, addGroup].map((button) => button.evaluate((element) => {
      const style = getComputedStyle(element);
      return { bg: style.backgroundColor, radius: style.borderRadius };
    })));
    assert.equal(paints[0].radius, "999px");
    assert.notEqual(paints[0].bg, paints[1].bg);
    assert.equal(paints[1].bg, paints[2].bg);
    assert.notEqual(paints[2].bg, "rgba(0, 0, 0, 0)");
    await addGroup.click();
    await dialog.getByLabel("第1层 条件 1 操作").selectOption("gt");
    await dialog.getByLabel("第1层 条件 1 值").fill("8");
    await dialog.getByRole("button", { name: "满足任一", exact: true }).first().click();
    await dialog.locator(".db-group").first().getByRole("button", { name: "添加一组", exact: true }).click();
    await dialog.getByLabel("第2层 条件 1 操作").selectOption("gt");
    await dialog.getByLabel("第2层 条件 1 值").fill("2");
    await dialog.getByRole("button", { name: "添加一组", exact: true }).last().click();
    await dialog.getByLabel("第3层 条件 1 操作").selectOption("lt");
    await dialog.getByLabel("第3层 条件 1 值").fill("6");
    assert.equal(await dialog.getByRole("button", { name: "添加一组", exact: true }).last().isDisabled(), true);
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    await until(async () => {
      const block = page.locator(".db-block");
      const smallCount = await block.getByRole("link", { name: "小", exact: true }).count();
      const middleCount = await block.getByRole("link", { name: "中", exact: true }).count();
      const largeCount = await block.getByRole("link", { name: "大", exact: true }).count();
      return smallCount === 0 && middleCount === 1 && largeCount === 1;
    }, "三层筛选留下中和大");
    await page.reload();
    await page.locator(".db-block").getByRole("link", { name: "中", exact: true }).waitFor();
    assert.equal(await page.locator(".db-block").getByRole("link", { name: "小", exact: true }).count(), 0);
    assert.equal(await page.locator(".db-block").getByRole("link", { name: "大", exact: true }).count(), 1);
    await page.getByRole("button", { name: "筛选", exact: true }).click();
    await page.getByRole("menuitem", { name: "高级筛选", exact: true }).click();
    const again = page.getByRole("dialog", { name: "高级筛选" });
    assert.equal(await again.getByRole("button", { name: "满足任一", exact: true }).first().getAttribute("aria-pressed"), "true");
    assert.equal(await again.getByLabel("第1层 条件 1 操作").inputValue(), "gt");
    assert.equal(await again.getByLabel("第1层 条件 1 值").inputValue(), "8");
    assert.equal(await again.getByLabel("第2层 条件 1 操作").inputValue(), "gt");
    assert.equal(await again.getByLabel("第3层 条件 1 操作").inputValue(), "lt");
    assert.equal(await again.getByLabel("第3层 条件 1 值").inputValue(), "6");
    assert.equal(await again.getByRole("button", { name: "添加一组", exact: true }).last().isDisabled(), true);
    const stored = await databaseOf(database.id);
    assert.equal(stored.filter.op, "or");
    assert.equal(stored.filter.items[1].op, "and");
    assert.equal(stored.filter.items[1].items[1].op, "and");
  } finally {
    await page.close();
  }
});

test("看板里改平铺筛选后，刷新仍是看板且嵌套筛选还在", async () => {
  const created = await createPage("看板筛选");
  const database = await createDatabase(created.id, "page");
  const number = await addProperty(database.id, { name: "数量", type: "number" });
  const status = await addProperty(database.id, {
    name: "状态",
    type: "status",
    options: [
      { name: "待办", group: "todo" },
      { name: "完成", group: "done" },
    ],
  });
  const row = await addRow(database.id, "甲");
  await writeCell(database.id, row.id, number.id, 9);
  await writeCell(database.id, row.id, status.id, status.options[0].id);
  const filter = {
    op: "or",
    items: [
      { propertyId: number.id, operator: "gt", value: 3 },
      { op: "and", items: [{ propertyId: number.id, operator: "eq", value: 1 }] },
    ],
  };
  await putView(database.id, {
    filters: [],
    sorts: [],
    type: "board",
    groupPropertyId: status.id,
    coverPropertyId: null,
    datePropertyId: null,
    filter,
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("button", { name: "看板", pressed: true }).waitFor();
    await page.getByRole("button", { name: "筛选", exact: true }).click();
    await page.getByRole("menuitem", { name: "数量", exact: true }).click();
    await page.getByLabel("条件 1 操作", { exact: true }).selectOption("is_empty");
    await page.getByRole("button", { name: "添加", exact: true }).click();
    await until(async () => (await page.getByRole("link", { name: "甲", exact: true }).count()) === 0, "数量不为空，甲离开看板");
    await page.getByRole("button", { name: "数量 为空", exact: true }).waitFor();
    await page.reload();
    await page.getByRole("button", { name: "看板", pressed: true }).waitFor();
    await page.getByRole("button", { name: "数量 为空", exact: true }).waitFor();
    assert.equal(await page.getByRole("link", { name: "甲", exact: true }).count(), 0);
    await page.getByRole("button", { name: "筛选", exact: true }).click();
    await page.getByRole("menuitem", { name: "高级筛选", exact: true }).click();
    const again = page.getByRole("dialog", { name: "高级筛选" });
    const root = again.locator(".db-group").first().locator("> .db-group-actions");
    await root.getByRole("button", { name: "满足全部", exact: true }).waitFor();
    assert.equal(await root.getByRole("button", { name: "满足全部", exact: true }).getAttribute("aria-pressed"), "true");
    const nested = again.locator(".db-group").nth(1).locator("> .db-group-actions");
    assert.equal(await nested.getByRole("button", { name: "满足任一", exact: true }).getAttribute("aria-pressed"), "true");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "数量 为空", exact: true }).click();
    assert.equal(await page.getByLabel("条件 2 操作", { exact: true }).inputValue(), "is_empty");
    const stored = await databaseOf(database.id);
    assert.equal(stored.type, "board");
    assert.equal(stored.groupPropertyId, status.id);
    assert.equal(stored.filters.length, 0);
    assert.equal(stored.filter.op, "and");
    assert.equal(stored.filter.items[0].op, "or");
    assert.equal(stored.filter.items[0].items[0].operator, "gt");
    assert.equal(stored.filter.items[0].items[1].op, "and");
    assert.equal(stored.filter.items[0].items[1].items[0].operator, "eq");
    assert.equal(stored.filter.items[1].operator, "is_empty");
  } finally {
    await page.close();
  }
});

test("嵌套筛选已经三层时，工具栏再加的条件不加进去", async () => {
  const created = await createPage("筛选满层");
  const database = await createDatabase(created.id, "page");
  const number = await addProperty(database.id, { name: "数量", type: "number" });
  const row = await addRow(database.id, "甲");
  await writeCell(database.id, row.id, number.id, 9);
  await putView(database.id, {
    filters: [],
    sorts: [],
    filter: {
      op: "or",
      items: [
        {
          op: "and",
          items: [{ op: "or", items: [{ propertyId: number.id, operator: "gt", value: 0 }] }],
        },
      ],
    },
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.locator(".db-block").getByRole("link", { name: "甲", exact: true }).waitFor();
    await page.getByRole("button", { name: "筛选", exact: true }).click();
    await page.getByRole("menuitem", { name: "数量", exact: true }).click();
    await page.getByLabel("条件 1 操作", { exact: true }).selectOption("is_empty");
    await page.getByRole("button", { name: "添加", exact: true }).click();
    await page.getByText("筛选最多 3 层、30 个条件，这条没有加上", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "数量 为空", exact: true }).count(), 0);
    assert.equal(await page.locator(".db-block").getByRole("link", { name: "甲", exact: true }).count(), 1);
    const stored = await databaseOf(database.id);
    assert.equal(stored.filters.length, 0);
    assert.equal(stored.filter.op, "or");
  } finally {
    await page.close();
  }
});

test("平铺条件和一层全满足一起保存，刷新后两行条件都还在", async () => {
  const created = await createPage("一层和条件");
  const database = await createDatabase(created.id, "page");
  const number = await addProperty(database.id, { name: "数量", type: "number" });
  const small = await addRow(database.id, "小");
  const large = await addRow(database.id, "大");
  await writeCell(database.id, small.id, number.id, 1);
  await writeCell(database.id, large.id, number.id, 9);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.locator(".db-block").getByRole("link", { name: "小", exact: true }).waitFor();
    await page.getByRole("button", { name: "筛选", exact: true }).click();
    await page.getByRole("menuitem", { name: "数量", exact: true }).click();
    await page.getByLabel("条件 1 操作", { exact: true }).selectOption("gt");
    await page.getByLabel("条件 1 值", { exact: true }).fill("0");
    await page.getByRole("button", { name: "添加", exact: true }).click();
    await page.getByRole("button", { name: "筛选", exact: true }).click();
    await page.getByRole("menuitem", { name: "高级筛选", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "高级筛选" });
    await dialog.getByText("可以把条件分组。组与组之间选满足全部，或满足任一。").waitFor();
    assert.equal(await dialog.getByLabel("第1层 条件 1 操作").inputValue(), "gt");
    assert.equal(await dialog.getByLabel("第1层 条件 1 值").inputValue(), "0");
    await dialog.getByRole("button", { name: "添加条件", exact: true }).click();
    await dialog.getByLabel("第1层 条件 2 操作").selectOption("gt");
    await dialog.getByLabel("第1层 条件 2 值").fill("8");
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    await until(async () => {
      const block = page.locator(".db-block");
      const smallCount = await block.getByRole("link", { name: "小", exact: true }).count();
      const largeCount = await block.getByRole("link", { name: "大", exact: true }).count();
      return smallCount === 0 && largeCount === 1;
    }, "一层全满足和大于 0 只留下大");
    await page.reload();
    await page.locator(".db-block").getByRole("link", { name: "大", exact: true }).waitFor();
    assert.equal(await page.locator(".db-block").getByRole("link", { name: "小", exact: true }).count(), 0);
    await page.getByRole("button", { name: "数量 大于 0", exact: true }).click();
    assert.equal(await page.getByLabel("条件 1 操作", { exact: true }).inputValue(), "gt");
    assert.equal(await page.getByLabel("条件 1 值", { exact: true }).inputValue(), "0");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "数量 大于 8", exact: true }).click();
    assert.equal(await page.getByLabel("条件 2 操作", { exact: true }).inputValue(), "gt");
    assert.equal(await page.getByLabel("条件 2 值", { exact: true }).inputValue(), "8");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "筛选", exact: true }).click();
    await page.getByRole("menuitem", { name: "高级筛选", exact: true }).click();
    const again = page.getByRole("dialog", { name: "高级筛选" });
    assert.equal(await again.getByLabel("第1层 条件 1 值").inputValue(), "0");
    assert.equal(await again.getByLabel("第1层 条件 2 值").inputValue(), "8");
    const stored = await databaseOf(database.id);
    assert.equal(stored.filter, null);
    assert.equal(stored.filters.length, 2);
    assert.equal(stored.filters[0].operator, "gt");
    assert.equal(stored.filters[1].operator, "gt");
    assert.equal(stored.filters[1].value, 8);
  } finally {
    await page.close();
  }
});

test("状态行和普通行在宽屏都是 40 像素，窄屏都是 44", async () => {
  const created = await createPage("行高");
  const database = await createDatabase(created.id, "page");
  const status = await addProperty(database.id, {
    name: "状态",
    type: "status",
    options: [{ name: "待办", group: "todo" }],
  });
  const note = await addProperty(database.id, { name: "备注", type: "text" });
  const filled = await addRow(database.id, "甲");
  const plain = await addRow(database.id, "乙");
  await writeCell(database.id, filled.id, status.id, status.options[0].id);
  await writeCell(database.id, plain.id, note.id, "普通");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.locator(".db-badge", { hasText: "待办" }).waitFor();
    const wide = await page.evaluate(() => Array.from(document.querySelectorAll("[data-db-row]")).map((row) => row.getBoundingClientRect().height));
    assert.equal(wide.length, 2, JSON.stringify(wide));
    assert.ok(wide.every((height) => Math.abs(height - 40) < 0.2), JSON.stringify(wide));
    await page.setViewportSize({ width: 400, height: 800 });
    await until(async () => {
      const narrow = await page.evaluate(() => Array.from(document.querySelectorAll("[data-db-row]")).map((row) => row.getBoundingClientRect().height));
      return narrow.length === 2 && narrow.every((height) => Math.abs(height - 44) < 0.2);
    }, "窄屏行高");
  } finally {
    await page.close();
  }
});

test("行菜单跟着表格和页面滚动", async () => {
  const created = await createPage("菜单跟随");
  const database = await createDatabase(created.id, "page");
  for (let index = 1; index <= 25; index += 1) {
    await addRow(database.id, `行${index}`);
  }
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.locator(".db-block").getByRole("link", { name: "行25", exact: true }).waitFor();
    const row = page.locator("[data-db-row]").first();
    await row.hover();
    await row.getByRole("button", { name: /的行菜单$/ }).click();
    await page.locator("#db-menu").waitFor();
    await page.evaluate(() => window.scrollTo(0, 80));
    await page.locator(".db-scroll").evaluate((element) => {
      element.scrollTop = 30;
    });
    await until(async () => {
      const dist = await page.evaluate(() => {
        const menu = document.getElementById("db-menu")?.getBoundingClientRect();
        const button = document.querySelector('.db-row-handle[aria-expanded="true"]')?.getBoundingClientRect();
        if (!menu || !button) {
          return 999;
        }
        return Math.abs(menu.top - button.bottom);
      });
      return dist <= 2;
    }, "菜单贴着按钮");
  } finally {
    await page.close();
  }
});

test("两个窗口同时新建，在途只有一行，结束后再点变成两行", async () => {
  const created = await createPage("双开新建");
  const database = await createDatabase(created.id, "page");
  const context = await browser.newContext();
  const left = await context.newPage({ viewport: { width: 1100, height: 800 } });
  const right = await context.newPage({ viewport: { width: 1100, height: 800 } });
  let pending = 0;
  const keys = [];
  let release = () => {};
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  await context.route("**/api/databases/*/rows", async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    pending += 1;
    keys.push(route.request().headers()["idempotency-key"]);
    await gate;
    await route.continue();
  });
  try {
    await openLibrary(left, created.id);
    await openLibrary(right, created.id);
    await left.getByRole("button", { name: "新建", exact: true }).waitFor();
    await right.getByRole("button", { name: "新建", exact: true }).waitFor();
    await left.getByRole("button", { name: "新建", exact: true }).click();
    await right.getByRole("button", { name: "新建", exact: true }).click();
    await until(() => pending >= 2, "两次新建都发出去了");
    assert.equal(keys[0], keys[1], "两个窗口共用一个标识");
    release();
    await until(async () => (await rowsOf(database.id)).length === 1, "在途只有一行");
    await until(async () => (await left.locator(".db-block").getByRole("link", { name: "无标题", exact: true }).count()) === 1, "左窗口只有一行");
    await context.unroute("**/api/databases/*/rows");
    await left.getByRole("button", { name: "新建", exact: true }).click();
    await until(async () => (await rowsOf(database.id)).length === 2, "再点变成两行");
    await until(async () => (await left.locator(".db-block").getByRole("link", { name: "无标题", exact: true }).count()) === 2, "左窗口变成两行");
  } finally {
    await context.unroute("**/api/databases/*/rows");
    await context.close();
  }
});

test("整页数据库只有新建是主按钮，内联数据库切到看板也没有", async () => {
  const host = await createPage("主按钮页");
  await createDatabase(host.id, "page");
  const inlineHost = await createPage("主按钮内联");
  const inline = await createDatabase(inlineHost.id, "inline");
  await putBlocks(inlineHost.id, [
    {
      id: "dbblockview",
      parentBlockId: null,
      sortKey: "a0",
      type: "databaseBlock",
      props: { databaseId: inline.id },
      content: null,
      baseVersion: null,
    },
  ]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, host.id);
    await page.getByRole("button", { name: "新建", exact: true }).waitFor();
    assert.equal(await page.locator("main .primary").count(), 1);
    assert.equal((await page.locator("main .primary").innerText()).trim(), "新建");
    await page.getByRole("button", { name: "看板", exact: true }).click();
    await page.getByRole("button", { name: "看板", pressed: true }).waitFor();
    await page.getByText("还没有单选或状态。先加一个，才能分成列。", { exact: true }).waitFor();
    assert.equal(await page.locator("main .primary").count(), 1);
    assert.equal(await page.locator(".db-block .primary").count(), 1);
    await openLibrary(page, inlineHost.id);
    await page.locator(".db-scroll").waitFor();
    assert.equal(await page.locator("main .primary").count(), 0);
    await page.getByRole("button", { name: "看板", exact: true }).click();
    await page.getByRole("button", { name: "看板", pressed: true }).waitFor();
    assert.equal(await page.locator("main .primary").count(), 0);
    assert.equal(await page.locator(".db-block .primary").count(), 0);
  } finally {
    await page.close();
  }
});

test("连续切换视图时，后发出的请求才是最终结果", async () => {
  const created = await createPage("竞态视图");
  const database = await createDatabase(created.id, "page");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const bodies = [];
  const settled = [];
  let releaseFirst = () => {};
  let sawFirst = false;
  try {
    await page.route(`**/api/databases/${database.id}/view`, async (route) => {
      const request = route.request();
      if (request.method() !== "PUT") {
        await route.continue();
        return;
      }
      const body = request.postDataJSON();
      bodies.push(body);
      if (!sawFirst) {
        sawFirst = true;
        await new Promise((resolve) => {
          releaseFirst = resolve;
        });
      }
      await route.continue();
      settled.push(body);
    });
    await openLibrary(page, created.id);
    await page.getByRole("button", { name: "表格", pressed: true }).waitFor();
    await page.getByRole("button", { name: "看板", exact: true }).click();
    await until(() => sawFirst, "先卡住第一次保存");
    await page.getByRole("button", { name: "列表", exact: true }).click();
    releaseFirst();
    await until(async () => (await page.getByRole("button", { name: "列表", exact: true }).getAttribute("aria-pressed")) === "true", "列表保持选中");
    assert.equal(await page.getByRole("button", { name: "看板", exact: true }).getAttribute("aria-pressed"), "false");
    await until(async () => bodies.at(-1)?.type === "list", "最后一次请求是列表");
    await until(() => settled.at(-1)?.type === "list", "最后一次保存已经落地");
    const stored = await databaseOf(database.id);
    assert.equal(stored.type, "list");
    assert.equal(bodies[0].type, "board");
    assert.equal(bodies.at(-1).type, "list");
  } finally {
    await page.close();
  }
});

test("连续加筛选时，后发出的请求才是最终结果", async () => {
  const created = await createPage("竞态筛选");
  const database = await createDatabase(created.id, "page");
  const number = await addProperty(database.id, { name: "数量", type: "number" });
  await addRow(database.id, "甲");
  await addRow(database.id, "乙");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const bodies = [];
  const settled = [];
  let releaseFirst = () => {};
  let sawFirst = false;
  try {
    await page.route(`**/api/databases/${database.id}/view`, async (route) => {
      const request = route.request();
      if (request.method() !== "PUT") {
        await route.continue();
        return;
      }
      const body = request.postDataJSON();
      bodies.push(body);
      if (!sawFirst) {
        sawFirst = true;
        await new Promise((resolve) => {
          releaseFirst = resolve;
        });
      }
      await route.continue();
      settled.push(body);
    });
    await openLibrary(page, created.id);
    await page.getByRole("link", { name: "甲", exact: true }).waitFor();
    await page.getByRole("link", { name: "乙", exact: true }).waitFor();
    await page.getByRole("button", { name: "筛选", exact: true }).click();
    await page.getByRole("menuitem", { name: "数量", exact: true }).click();
    await page.getByLabel("条件 1 操作").selectOption("gt");
    await page.getByLabel("条件 1 值").fill("0");
    await page.getByRole("button", { name: "添加", exact: true }).click();
    await until(() => sawFirst, "先卡住第一次筛选");
    await page.getByRole("button", { name: "数量 大于 0", exact: true }).waitFor();
    await page.getByRole("button", { name: "筛选", exact: true }).click();
    await page.getByRole("menuitem", { name: "数量", exact: true }).click();
    await page.getByLabel("条件 2 操作").selectOption("gt");
    await page.getByLabel("条件 2 值").fill("8");
    await page.getByRole("button", { name: "添加", exact: true }).click();
    await page.getByRole("button", { name: "数量 大于 8", exact: true }).waitFor();
    releaseFirst();
    await until(async () => bodies.at(-1)?.filters?.length === 2, "最后一次请求带两条筛选");
    await until(() => settled.at(-1)?.filters?.length === 2, "最后一次保存已经落地");
    await page.getByRole("button", { name: "数量 大于 0", exact: true }).waitFor();
    await page.getByRole("button", { name: "数量 大于 8", exact: true }).waitFor();
    const stored = await databaseOf(database.id);
    assert.equal(stored.filters.length, 2);
    assert.equal(stored.filters[0].propertyId, number.id);
    assert.equal(bodies[0].filters.length, 1);
    assert.equal(bodies.at(-1).filters.length, 2);
  } finally {
    await page.close();
  }
});

test("后一次视图保存失败时，界面停在服务器已经接受的那次", async () => {
  const created = await createPage("竞态失败");
  const database = await createDatabase(created.id, "page");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  let releaseFirst = () => {};
  let sawFirst = false;
  try {
    await page.route(`**/api/databases/${database.id}/view`, async (route) => {
      const request = route.request();
      if (request.method() !== "PUT") {
        await route.continue();
        return;
      }
      if (!sawFirst) {
        sawFirst = true;
        await new Promise((resolve) => {
          releaseFirst = resolve;
        });
        await route.continue();
        return;
      }
      await route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
    });
    await openLibrary(page, created.id);
    await page.getByRole("button", { name: "表格", pressed: true }).waitFor();
    await page.getByRole("button", { name: "看板", exact: true }).click();
    await until(() => sawFirst, "先卡住第一次保存");
    await page.getByRole("button", { name: "列表", exact: true }).click();
    releaseFirst();
    await page.getByRole("alert").filter({ hasText: "没能保存视图" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "看板", exact: true }).getAttribute("aria-pressed"), "true");
    assert.equal(await page.getByRole("button", { name: "列表", exact: true }).getAttribute("aria-pressed"), "false");
    assert.equal(await page.getByRole("button", { name: "表格", exact: true }).getAttribute("aria-pressed"), "false");
    const stored = await databaseOf(database.id);
    assert.equal(stored.type, "board");
  } finally {
    await page.close();
  }
});

test("切换数据库后前一个数据库迟到的视图保存不会污染当前数据库的回退配置", async () => {
  const host = await createPage("跨库视图甲");
  const firstDb = await createDatabase(host.id, "inline");
  const secondDb = await createDatabase(host.id, "inline");
  const blockId = `cross-${firstDb.id.slice(0, 8)}`;
  await putBlocks(host.id, [
    {
      id: blockId,
      parentBlockId: null,
      sortKey: "a0",
      type: "databaseBlock",
      props: { databaseId: firstDb.id },
      content: null,
      baseVersion: null,
    },
  ]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  let releaseFirst = () => {};
  let sawFirst = false;
  try {
    await page.route(`**/api/databases/${firstDb.id}/view`, async (route) => {
      const request = route.request();
      if (request.method() !== "PUT") {
        await route.continue();
        return;
      }
      sawFirst = true;
      await new Promise((resolve) => {
        releaseFirst = resolve;
      });
      await route.continue();
    });
    await page.route(`**/api/databases/${secondDb.id}/view`, async (route) => {
      const request = route.request();
      if (request.method() !== "PUT") {
        await route.continue();
        return;
      }
      await route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
    });
    await openLibrary(page, host.id);
    await page.getByRole("button", { name: "表格", pressed: true }).waitFor();
    await page.getByRole("button", { name: "看板", exact: true }).click();
    await until(() => sawFirst, "先卡住第一个数据库的视图保存");
    await retargetDatabaseBlock(page, secondDb.id);
    await page.getByRole("button", { name: "表格", pressed: true }).waitFor();

    const firstSaved = page.waitForResponse(
      (res) => res.url().includes(`/api/databases/${firstDb.id}/view`) && res.request().method() === "PUT",
    );
    releaseFirst();
    await firstSaved;

    await page.getByRole("button", { name: "列表", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "没能保存视图" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "表格", exact: true }).getAttribute("aria-pressed"), "true");
    assert.equal(await page.getByRole("button", { name: "看板", exact: true }).getAttribute("aria-pressed"), "false");
    assert.equal(await page.getByRole("button", { name: "列表", exact: true }).getAttribute("aria-pressed"), "false");
    const firstStored = await databaseOf(firstDb.id);
    const secondStored = await databaseOf(secondDb.id);
    assert.equal(firstStored.type, "board");
    assert.equal(secondStored.type, "table");
  } finally {
    await page.close();
  }
});

test("筛选保存失败后的重读期间又改视图，成功之后不再留下没能保存视图", async () => {
  const created = await createPage("失败重读");
  const database = await createDatabase(created.id, "page");
  await addProperty(database.id, { name: "数量", type: "number" });
  await addRow(database.id, "甲");
  await addRow(database.id, "乙");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  let releaseFirst = () => {};
  let releaseRows = () => {};
  let sawFirst = false;
  let puts = 0;
  let failed = false;
  let sawReload = false;
  try {
    await page.route(`**/api/databases/${database.id}/view`, async (route) => {
      const request = route.request();
      if (request.method() !== "PUT") {
        await route.continue();
        return;
      }
      puts += 1;
      if (puts === 1) {
        sawFirst = true;
        await new Promise((resolve) => {
          releaseFirst = resolve;
        });
        await route.continue();
        return;
      }
      if (puts === 2) {
        failed = true;
        await route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
        return;
      }
      await route.continue();
    });
    await page.route(`**/api/databases/${database.id}/rows**`, async (route) => {
      const request = route.request();
      if (request.method() !== "GET" || !failed || sawReload) {
        await route.continue();
        return;
      }
      sawReload = true;
      await new Promise((resolve) => {
        releaseRows = resolve;
      });
      await route.continue();
    });
    await openLibrary(page, created.id);
    await page.getByRole("link", { name: "甲", exact: true }).waitFor();
    await page.getByRole("button", { name: "筛选", exact: true }).click();
    await page.getByRole("menuitem", { name: "数量", exact: true }).click();
    await page.getByLabel("条件 1 操作").selectOption("gt");
    await page.getByLabel("条件 1 值").fill("0");
    await page.getByRole("button", { name: "添加", exact: true }).click();
    await until(() => sawFirst, "先卡住第一次筛选");
    await page.getByRole("button", { name: "数量 大于 0", exact: true }).waitFor();
    await page.getByRole("button", { name: "筛选", exact: true }).click();
    await page.getByRole("menuitem", { name: "数量", exact: true }).click();
    await page.getByLabel("条件 2 操作").selectOption("gt");
    await page.getByLabel("条件 2 值").fill("8");
    await page.getByRole("button", { name: "添加", exact: true }).click();
    await page.getByRole("button", { name: "数量 大于 8", exact: true }).waitFor();
    releaseFirst();
    await until(() => sawReload, "失败回退正在重读行");
    await page.getByRole("button", { name: "看板", exact: true }).click();
    releaseRows();
    await page.getByRole("button", { name: "看板", pressed: true }).waitFor();
    assert.deepEqual(await page.locator("[role=alert]").allInnerTexts(), []);
  } finally {
    await page.close();
  }
});

test("画廊封面只用文件地址，文字和已删除的文件都不成图片", async () => {
  const created = await createPage("画廊封面");
  const database = await createDatabase(created.id, "page");
  const cover = await addProperty(database.id, { name: "封面", type: "file" });
  const picture = await uploadReady("https://evil.example/pic.png", "image/png", PNG);
  const notes = await uploadReady("笔记.txt", "text/plain", Buffer.from("笔记"));
  const gone = await uploadReady("旧图.png", "image/png", PNG);
  const photo = await addRow(database.id, "照片");
  const text = await addRow(database.id, "笔记行");
  const missing = await addRow(database.id, "缺图");
  await writeCell(database.id, photo.id, cover.id, picture);
  await writeCell(database.id, text.id, cover.id, notes);
  await writeCell(database.id, missing.id, cover.id, gone);
  const removed = await api(`/api/files/${gone}`, { method: "DELETE" });
  assert.equal(removed.status, 409, removed.text);
  queryLocalSql(server.persistDir, `DELETE FROM files WHERE id = '${gone}'`);
  await putView(database.id, {
    filters: [],
    sorts: [],
    type: "gallery",
    groupPropertyId: null,
    coverPropertyId: cover.id,
    datePropertyId: null,
    filter: null,
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("button", { name: "画廊", pressed: true }).waitFor();
    const photoCard = page.locator(".db-gcard", { has: page.getByRole("link", { name: "照片", exact: true }) });
    const image = photoCard.locator("img");
    await image.waitFor();
    const src = await image.getAttribute("src");
    assert.equal(src, `/api/files/${encodeURIComponent(picture)}/content`);
    assert.equal(src.includes("evil.example"), false);
    assert.equal(await image.getAttribute("alt"), "https://evil.example/pic.png");
    const noteCard = page.locator(".db-gcard", { has: page.getByRole("link", { name: "笔记行", exact: true }) });
    await noteCard.getByText("笔记.txt", { exact: true }).waitFor();
    assert.equal(await noteCard.locator("img").count(), 0);
    const missingCard = page.locator(".db-gcard", { has: page.getByRole("link", { name: "缺图", exact: true }) });
    await missingCard.getByText("文件已删除", { exact: true }).waitFor();
    assert.equal(await missingCard.locator("img").count(), 0);
  } finally {
    await page.close();
  }
});

test("看板没选分组时说明怎么分列，选中状态后才出现列", async () => {
  const created = await createPage("看板空态");
  const database = await createDatabase(created.id, "page");
  const status = await addProperty(database.id, {
    name: "状态",
    type: "status",
    options: [
      { name: "待办", group: "todo" },
      { name: "完成", group: "done" },
    ],
  });
  const row = await addRow(database.id, "甲");
  await writeCell(database.id, row.id, status.id, status.options[0].id);
  await putView(database.id, {
    filters: [],
    sorts: [],
    type: "board",
    groupPropertyId: null,
    coverPropertyId: null,
    datePropertyId: null,
    filter: null,
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("button", { name: "看板", pressed: true }).waitFor();
    await page.getByText("先在上面的分组里选一个单选或状态，列才会出现。", { exact: true }).waitFor();
    assert.equal(await page.locator(".db-bcard").count(), 0);
    assert.equal(await page.getByRole("link", { name: "甲", exact: true }).count(), 0);
    assert.equal(await page.getByLabel("看板分组属性").count(), 0);
    await page.getByLabel("分组").selectOption({ label: "状态" });
    await page.getByRole("region", { name: "待办" }).getByRole("link", { name: "甲", exact: true }).waitFor();
    await page.getByRole("region", { name: "完成" }).waitFor();
  } finally {
    await page.close();
  }
});

function visibleDate(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  assert.ok(match, iso);
  return `${Number(match[2])}月${Number(match[3])}日`;
}

async function box(locator) {
  const value = await locator.boundingBox();
  assert.ok(value);
  return value;
}

function inside(inner, outer, label) {
  assert.ok(inner.x >= outer.x - 1, `${label} left ${inner.x} ${outer.x}`);
  assert.ok(inner.y >= outer.y - 1, `${label} top`);
  assert.ok(inner.x + inner.width <= outer.x + outer.width + 1, `${label} right`);
  assert.ok(inner.y + inner.height <= outer.y + outer.height + 1, `${label} bottom`);
}

test("日历按钮显示短日期，窄屏标题停在卡片里", async () => {
  const created = await createPage("日历短日期");
  const database = await createDatabase(created.id, "page");
  const date = await addProperty(database.id, { name: "日期", type: "date" });
  const row = await addRow(database.id, "乙");
  const longTitle = "这是一条放不进窄日历格子的长标题";
  const long = await addRow(database.id, longTitle);
  await addRow(database.id, "后补");
  const day = stamp(15);
  await writeCell(database.id, row.id, date.id, day);
  await writeCell(database.id, long.id, date.id, day);
  await putView(database.id, {
    filters: [],
    sorts: [],
    type: "calendar",
    groupPropertyId: null,
    coverPropertyId: null,
    datePropertyId: date.id,
    filter: null,
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    const label = visibleDate(day);
    const dated = page.getByRole("button", { name: "改乙的日期" });
    await dated.waitFor();
    assert.equal((await dated.innerText()).replace(/\s+/g, ""), label);
    assert.equal((await page.getByRole("button", { name: "改后补的日期" }).innerText()).replace(/\s+/g, ""), "未定");
    const grip = await box(page.getByRole("button", { name: "拖动乙" }));
    const title = await box(page.getByRole("link", { name: "乙", exact: true }));
    assert.ok(title.y < grip.y + grip.height && grip.y < title.y + title.height, "宽屏标题和拖动点同一行");
    const wideCard = page.getByRole("region", { name: day }).locator(".db-ccard").filter({ has: page.getByRole("link", { name: "乙", exact: true }) });
    inside(await box(dated), await box(wideCard), "宽屏日期按钮");

    await page.setViewportSize({ width: 560, height: 900 });
    const narrowCard = page.getByRole("region", { name: day }).locator(".db-ccard").filter({ hasText: longTitle });
    const narrowTitle = narrowCard.getByRole("link", { name: longTitle, exact: true });
    await narrowTitle.waitFor();
    inside(await box(narrowTitle), await box(narrowCard), "窄屏标题");
    const metrics = await narrowTitle.evaluate((node) => ({ scroll: node.scrollWidth, client: node.clientWidth }));
    assert.ok(metrics.client >= 24, `标题宽 ${metrics.client}`);
    assert.ok(metrics.scroll > metrics.client + 1, "长标题被省略");
    const narrowDate = narrowCard.getByRole("button", { name: `改${longTitle}的日期` });
    assert.equal((await narrowDate.innerText()).replace(/\s+/g, ""), label);
    inside(await box(narrowDate), await box(narrowCard), "窄屏日期按钮");
    const dateFits = await narrowDate.evaluate((node) => node.scrollWidth <= node.clientWidth + 1);
    assert.equal(dateFits, true);
    const shortCard = page.getByRole("region", { name: day }).locator(".db-ccard").filter({ has: page.getByRole("link", { name: "乙", exact: true }) });
    const shortTitle = shortCard.getByRole("link", { name: "乙", exact: true });
    const shortBox = await box(shortTitle);
    const shortCardBox = await box(shortCard);
    inside(shortBox, shortCardBox, "窄屏短标题");
    const glyphRight = await shortTitle.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getBoundingClientRect().right;
    });
    assert.ok(shortCardBox.x + shortCardBox.width - glyphRight >= 6, `短标题贴边 ${glyphRight}`);
    const pageFits = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
    assert.equal(pageFits, true);

    await page.setViewportSize({ width: 700, height: 900 });
    const midCard = page.getByRole("region", { name: day }).locator(".db-ccard").filter({ hasText: longTitle });
    const midTitle = midCard.getByRole("link", { name: longTitle, exact: true });
    const midDate = midCard.getByRole("button", { name: `改${longTitle}的日期` });
    await midTitle.waitFor();
    inside(await box(midTitle), await box(midCard), "700 标题");
    inside(await box(midDate), await box(midCard), "700 日期按钮");
    const midTitleClip = await midTitle.evaluate((node) => node.scrollWidth > node.clientWidth + 1 && node.clientWidth >= 24);
    assert.equal(midTitleClip, true);
    const midDateFits = await midDate.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const ink = range.getBoundingClientRect();
      const card = node.closest(".db-ccard").getBoundingClientRect();
      return node.scrollWidth <= node.clientWidth + 1 && ink.right <= card.right + 1 && ink.left >= card.left - 1;
    });
    assert.equal(midDateFits, true);
  } finally {
    await page.close();
  }
});

async function itemGap(text, button) {
  const lead = await box(text);
  const action = await box(button);
  const overlapsY = lead.y < action.y + action.height && action.y < lead.y + lead.height;
  if (overlapsY && action.x >= lead.x) {
    return action.x - (lead.x + lead.width);
  }
  return action.y - (lead.y + lead.height);
}

test("没有行时，说明和新建之间留出间距", async () => {
  const created = await createPage("空库间距");
  await createDatabase(created.id, "page");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("button", { name: "看板", exact: true }).click();
    await page.getByRole("button", { name: "看板", pressed: true }).waitFor();
    const note = page.getByText("还没有行", { exact: true });
    const create = page.getByRole("button", { name: "新建", exact: true });
    await note.waitFor();
    const wide = await itemGap(note, create);
    assert.ok(wide >= 11.5 && wide <= 12.5, `1280 间距 ${wide}`);
    await page.setViewportSize({ width: 560, height: 800 });
    const narrow = await itemGap(note, create);
    assert.ok(narrow >= 11.5 && narrow <= 12.5, `560 间距 ${narrow}`);
    await page.getByRole("button", { name: "表格", exact: true }).click();
    await page.getByRole("button", { name: "表格", pressed: true }).waitFor();
    const tableGap = await itemGap(page.getByText("还没有行", { exact: true }), page.getByRole("button", { name: "新建", exact: true }));
    assert.ok(tableGap >= 11.5 && tableGap <= 12.5, `表格间距 ${tableGap}`);
  } finally {
    await page.close();
  }
});

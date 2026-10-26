import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { after, before, test } from "node:test";
import { launchBrowser } from "../scripts/browser.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";

const shotDir = "/workspace/workbench-wt/step8-ui/step8-shots";

let server;
let browser;

async function until(check, message, ms = 10000) {
  const deadline = Date.now() + ms;
  let last = null;
  while (Date.now() < deadline) {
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

async function api(pathname, options = {}) {
  const response = await fetch(`${server.origin}${pathname}`, {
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

async function putBlocks(pageId, upserts) {
  const result = await api(`/api/pages/${pageId}/blocks`, {
    method: "PUT",
    body: JSON.stringify({ upserts, deletes: [] }),
  });
  assert.equal(result.status, 200, result.text);
  return result.body.blocks;
}

async function getBlocks(pageId) {
  const result = await api(`/api/pages/${pageId}/blocks?pageSize=50`);
  assert.equal(result.status, 200, result.text);
  return result.body.blocks;
}

async function pageIds() {
  const result = await api("/api/pages");
  assert.equal(result.status, 200, result.text);
  assert.equal(result.body.nextCursor, null);
  return result.body.pages.map((item) => item.id).sort();
}

async function openLibrary(page) {
  await page.goto(`${server.origin}/#/library`);
  await until(() => page.getByRole("heading", { level: 1, name: "资料", exact: true }).isVisible(), "资料");
  await until(async () => (await page.locator("main [role=status]").count()) === 0, "资料就绪");
}

async function openPage(page, id) {
  await page.goto(`${server.origin}/#/library/${encodeURIComponent(id)}`);
  await page.locator("main .bn-editor").waitFor();
}

async function activate(locator) {
  await locator.focus();
  await locator.page().keyboard.press("Enter");
}

async function chooseMenu(page, name) {
  for (let step = 0; step < 20; step += 1) {
    const label = await page.evaluate(() => document.activeElement?.textContent ?? "");
    if (label.includes(name)) {
      await page.keyboard.press("Enter");
      return;
    }
    await page.keyboard.press("ArrowDown");
  }
  throw new Error(name);
}

async function openTemplateMenu(page) {
  const arrow = page.getByRole("button", { name: "从模板新建", exact: true });
  await arrow.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu", { name: "从模板新建" });
  await menu.waitFor();
  return menu;
}

async function sideSettled(page) {
  await until(
    async () => page.locator("nav.side").evaluate((node) => getComputedStyle(node).visibility === "hidden"),
    "窄屏侧栏收起",
  );
}

async function noHorizontalScroll(page) {
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
  assert.equal(fits, true);
}

async function hashId(page) {
  return page.evaluate(() => {
    const hash = window.location.hash;
    const prefix = "#/library/";
    return hash.startsWith(prefix) ? decodeURIComponent(hash.slice(prefix.length)) : "";
  });
}

before(async () => {
  server = await startLocalWorker();
  browser = await launchBrowser();
  await mkdir(shotDir, { recursive: true });
});

after(async () => {
  await browser?.close();
  await server?.stop();
});

test("单击新建仍是空白页，箭头菜单可以键盘新建空白模板", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page);
    const create = page.getByRole("button", { name: "新建页面", exact: true });
    await create.focus();
    await page.keyboard.press("Enter");
    const title = page.locator("main").getByRole("textbox", { name: "页面标题", exact: true });
    await until(() => title.evaluate((element) => element === document.activeElement), "标题聚焦");
    assert.equal(await title.inputValue(), "");
    const blankId = await hashId(page);
    assert.notEqual(blankId, "");
    await page.locator("main .bn-editor").waitFor();
    const templates = await api("/api/templates?kind=page");
    assert.equal(templates.status, 200, templates.text);
    assert.equal(templates.body.templates.some((item) => item.pageId === blankId), false);
    await activate(page.locator("main nav").getByRole("link", { name: "资料", exact: true }));
    await until(() => page.getByRole("heading", { level: 1, name: "资料", exact: true }).isVisible(), "回到资料");
    await create.focus();
    await page.keyboard.press("Tab");
    const arrow = page.getByRole("button", { name: "从模板新建", exact: true });
    assert.equal(await arrow.evaluate((element) => element === document.activeElement), true);
    const wide = await arrow.boundingBox();
    assert.ok(wide);
    assert.equal(wide.width >= 40 && wide.height >= 40, true);
    const className = (await arrow.getAttribute("class")) ?? "";
    assert.equal(className.includes("primary"), false);
    assert.equal(await page.locator(".primary").count(), 1);
    assert.equal((await page.locator(".primary").innerText()).trim(), "新建页面");
    const menu = await openTemplateMenu(page);
    await menu.getByText("还没有模板", { exact: true }).waitFor();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await until(() => page.getByText("这是模板，资料列表里不会出现", { exact: true }).isVisible(), "空白模板");
    const templateId = await hashId(page);
    assert.notEqual(templateId, "");
    assert.equal(await page.locator(`nav a[href="#/library/${templateId}"]`).count(), 0);
    const listed = await api("/api/templates?kind=page");
    assert.equal(listed.body.templates.some((item) => item.pageId === templateId), true);
  } finally {
    await page.close();
  }
});

test("存成模板后原页不动，套用得到正文和没有数据行的新库", async () => {
  const source = await createPage("周报模板ui");
  const database = await api("/api/databases", {
    method: "POST",
    body: JSON.stringify({ pageId: source.id, placement: "inline" }),
  });
  assert.equal(database.status, 201, database.text);
  const row = await api(`/api/databases/${database.body.id}/rows`, {
    method: "POST",
    body: JSON.stringify({ title: "不该抄走的行" }),
  });
  assert.equal(row.status, 201, row.text);
  await putBlocks(source.id, [
    {
      id: "tpl-sentence",
      parentBlockId: null,
      sortKey: "a0",
      type: "paragraph",
      props: {},
      content: [{ type: "text", text: "抄来的正文", styles: {} }],
      baseVersion: null,
    },
    {
      id: "tpl-db",
      parentBlockId: null,
      sortKey: "a1",
      type: "databaseBlock",
      props: { databaseId: database.body.id },
      content: null,
      baseVersion: null,
    },
  ]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, source.id);
    await page.getByText("抄来的正文", { exact: true }).waitFor();
    await page.locator("main").getByRole("textbox", { name: "页面标题", exact: true }).focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    await chooseMenu(page, "存成模板");
    await until(() => page.getByText("已存成模板", { exact: true }).isVisible(), "已存成模板");
    const sourceBlocks = await getBlocks(source.id);
    assert.equal(sourceBlocks.some((block) => JSON.stringify(block.content).includes("抄来的正文")), true);
    assert.equal(sourceBlocks.some((block) => block.props?.databaseId === database.body.id), true);
    const originalRows = await api(`/api/databases/${database.body.id}/rows?unfiltered=1`);
    assert.equal(originalRows.body.rows.some((item) => item.title === "不该抄走的行"), true);
    await activate(page.locator("main nav").getByRole("link", { name: "资料", exact: true }));
    await until(() => page.getByRole("heading", { level: 1, name: "资料", exact: true }).isVisible(), "回到资料");
    const menu = await openTemplateMenu(page);
    await menu.getByRole("menuitem", { name: "周报模板ui", exact: true }).waitFor();
    assert.equal(await page.locator(".primary").count(), 1);
    assert.equal((await page.locator(".primary").innerText()).trim(), "新建页面");
    await page.screenshot({ path: `${shotDir}/template-1280.png` });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.screenshot({ path: `${shotDir}/template-dark.png` });
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 560, height: 800 });
    await sideSettled(page);
    const arrow = page.getByRole("button", { name: "从模板新建", exact: true });
    const narrow = await arrow.boundingBox();
    assert.ok(narrow);
    assert.equal(narrow.width >= 44 && narrow.height >= 44, true);
    await noHorizontalScroll(page);
    await page.screenshot({ path: `${shotDir}/template-560.png` });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.keyboard.press("Escape");
    await until(async () => (await page.getByRole("menu", { name: "从模板新建" }).count()) === 0, "菜单关闭");
    await openTemplateMenu(page);
    await activate(page.getByRole("menuitem", { name: "周报模板ui", exact: true }));
    await until(async () => {
      const id = await hashId(page);
      return id !== "" && id !== source.id;
    }, "套用后的新页");
    const createdId = await hashId(page);
    await page.getByText("抄来的正文", { exact: true }).waitFor();
    assert.equal(await page.locator("main").getByRole("textbox", { name: "页面标题", exact: true }).inputValue(), "");
    await page.locator("main").getByText("还没有行", { exact: true }).waitFor();
    assert.equal(await page.locator("main").getByText("不该抄走的行", { exact: true }).count(), 0);
    const copyBlocks = await getBlocks(createdId);
    const copied = copyBlocks.find((block) => block.type === "databaseBlock");
    assert.ok(copied);
    assert.notEqual(copied.props.databaseId, database.body.id);
    const copiedRows = await api(`/api/databases/${copied.props.databaseId}/rows?unfiltered=1`);
    assert.equal(copiedRows.body.rows.length, 0);
    const still = await api(`/api/databases/${database.body.id}/rows?unfiltered=1`);
    assert.equal(still.body.rows.some((item) => item.title === "不该抄走的行"), true);
  } finally {
    await page.close();
  }
});

test("套用模板失败时说明没建成，页面名单不变", async () => {
  const created = await api("/api/templates", {
    method: "POST",
    body: JSON.stringify({ kind: "page", title: "会失败的模板", databaseId: null }),
  });
  assert.equal(created.status, 201, created.text);
  await putBlocks(created.body.pageId, [
    {
      id: "fail-sentence",
      parentBlockId: null,
      sortKey: "a0",
      type: "paragraph",
      props: {},
      content: [{ type: "text", text: "不该留下的半页", styles: {} }],
      baseVersion: null,
    },
  ]);
  const before = await pageIds();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.route(/\/api\/pages$/, async (route) => {
    const request = route.request();
    if (request.method() === "POST" && (request.postData() ?? "").includes("templateId")) {
      await route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "VALIDATION_ERROR", message: "template" } }),
      });
      return;
    }
    await route.continue();
  });
  try {
    await openLibrary(page);
    await openTemplateMenu(page);
    await activate(page.getByRole("menuitem", { name: "会失败的模板", exact: true }));
    await page.getByRole("alert").filter({ hasText: "没建成" }).waitFor();
    assert.equal(await page.evaluate(() => location.hash), "#/library");
    assert.deepEqual(await pageIds(), before);
    assert.equal(await page.getByText("不该留下的半页", { exact: true }).count(), 0);
  } finally {
    await page.unroute(/\/api\/pages$/).catch(() => {});
    await page.close();
  }
});

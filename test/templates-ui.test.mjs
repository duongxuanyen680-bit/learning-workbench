import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { after, before, test } from "node:test";
import { launchBrowser } from "../scripts/browser.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";
import { createTestArtifactsDir, shouldKeepTestArtifacts } from "../scripts/test-helpers.mjs";

const shotDir = createTestArtifactsDir("templates-ui");

let server;
let browser;

async function until(check, message, ms = 10000) {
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

function nextFrames(page) {
  return page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve(undefined));
        });
      }),
  );
}

async function activate(locator) {
  const page = locator.page();
  await locator.focus();
  const ready = await locator.evaluate((element) => {
    window.__enterHit = "没收到 Enter";
    addEventListener(
      "keydown",
      (event) => {
        if (event.key !== "Enter") {
          return;
        }
        const target = event.target;
        window.__enterHit =
          target === element
            ? "item"
            : `${target.tagName}[${target.getAttribute?.("role") ?? ""}]${target.getAttribute?.("aria-label") ?? ""}${target.isConnected ? "" : "(已卸载)"}`;
      },
      { capture: true, once: true },
    );
    return {
      focused: element === document.activeElement,
      disabled: element.disabled === true,
      connected: element.isConnected,
    };
  });
  if (!ready.focused || ready.disabled || !ready.connected) {
    throw new Error(`activate: 按 Enter 前目标不可用 ${JSON.stringify(ready)}`);
  }
  await page.keyboard.press("Enter");
  const hit = await page.evaluate(() => window.__enterHit);
  if (hit !== "item") {
    throw new Error(`activate: Enter 落在 ${hit}`);
  }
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
  // 切页的滑入还没停时，量到的宽度会带浮点误差。
  await page.evaluate(() => Promise.all(document.getAnimations().map((item) => item.finished.catch(() => undefined))));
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
  if (!shouldKeepTestArtifacts()) await rm(shotDir, { recursive: true, force: true });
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
    assert.equal(templates.body.templates.some((item) => item.id === blankId), false);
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
    const empty = menu.getByText("还没有模板", { exact: true });
    await empty.waitFor();
    const emptyTone = await empty.evaluate((element) => {
      const probe = document.createElement("span");
      probe.style.color = "var(--muted)";
      document.body.appendChild(probe);
      const expected = getComputedStyle(probe).color;
      probe.remove();
      return { color: getComputedStyle(element).color, expected };
    });
    assert.equal(emptyTone.color, emptyTone.expected);
    const caption = menu.getByText("从模板新建", { exact: true });
    await caption.waitFor({ timeout: 3000 });
    const captionStyle = await caption.evaluate((element) => {
      const probe = document.createElement("span");
      probe.style.color = "var(--muted)";
      document.body.appendChild(probe);
      const expected = getComputedStyle(probe).color;
      probe.remove();
      const style = getComputedStyle(element);
      return { tag: element.tagName, size: style.fontSize, color: style.color, expected };
    });
    assert.equal(captionStyle.tag, "P");
    assert.equal(captionStyle.size, "12px");
    assert.equal(captionStyle.color, captionStyle.expected);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await until(() => page.getByText("这是模板，资料列表里不会出现", { exact: true }).isVisible(), "空白模板");
    const templateId = await hashId(page);
    assert.notEqual(templateId, "");
    assert.equal(await page.locator(`nav a[href="#/library/${templateId}"]`).count(), 0);
    const listed = await api("/api/templates?kind=page");
    assert.equal(listed.body.templates.some((item) => item.id === templateId), true);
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
    await nextFrames(page);
    await page.keyboard.press("Escape");
    await until(async () => (await page.getByRole("menu", { name: "从模板新建" }).count()) === 0, "菜单关闭");
    await openTemplateMenu(page);
    await activate(page.getByRole("menuitem", { name: "周报模板ui", exact: true }));
    try {
      await until(async () => {
        const id = await hashId(page);
        return id !== "" && id !== source.id;
      }, "套用后的新页");
    } catch (error) {
      const scene = await page.evaluate(() => {
        const menu = document.querySelector('[role="menu"][aria-label="从模板新建"]');
        const item = [...document.querySelectorAll('[role="menuitem"]')].find((node) => node.textContent === "周报模板ui");
        const failedAlert = [...document.querySelectorAll('[role="alert"]')].some((node) =>
          (node.textContent ?? "").includes("没建成"),
        );
        return {
          hash: location.hash,
          menuOpen: menu !== null,
          itemDisabled: item instanceof HTMLButtonElement ? item.disabled : null,
          failedAlert,
        };
      });
      const failure = error instanceof Error ? error : new Error(String(error));
      failure.message += ` ${JSON.stringify(scene)}`;
      throw failure;
    }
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

test("刷新还没回来时，已经列出的模板仍能套用", async () => {
  const source = await createPage("刷新前套用");
  await putBlocks(source.id, [
    {
      id: "refresh-sentence",
      parentBlockId: null,
      sortKey: "a0",
      type: "paragraph",
      props: {},
      content: [{ type: "text", text: "刷新前的正文", styles: {} }],
      baseVersion: null,
    },
  ]);
  const saved = await api(`/api/pages/${source.id}/template`, {
    method: "POST",
    headers: { "Idempotency-Key": "refresh-hold-once" },
    body: "{}",
  });
  assert.equal(saved.status, 201, saved.text);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  let fetches = 0;
  let release = () => {};
  await page.route(/\/api\/templates\?kind=page/, async (route) => {
    fetches += 1;
    if (fetches > 1) {
      await new Promise((resolve) => {
        release = resolve;
      });
    }
    try {
      await route.continue();
    } catch {
      // 页面关掉时，扣住的刷新可能已经结束。
    }
  });
  try {
    await openLibrary(page);
    const menu = await openTemplateMenu(page);
    await menu.getByRole("menuitem", { name: "刷新前套用", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await until(async () => (await page.getByRole("menu", { name: "从模板新建" }).count()) === 0, "菜单关闭");
    await openTemplateMenu(page);
    await until(
      async () => page.getByRole("menuitem", { name: "刷新前套用", exact: true }).isVisible(),
      "刷新回来之前菜单项还在",
    );
    await activate(page.getByRole("menuitem", { name: "刷新前套用", exact: true }));
    await until(async () => {
      const id = await hashId(page);
      return id !== "" && id !== source.id;
    }, "套用后的新页");
    await page.getByText("刷新前的正文", { exact: true }).waitFor();
  } finally {
    release();
    await page.unroute(/\/api\/templates\?kind=page/).catch(() => {});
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

test("模板菜单里的空标题叫做无标题模板", async () => {
  const blank = await api("/api/templates", {
    method: "POST",
    body: JSON.stringify({ kind: "page", title: "", databaseId: null }),
  });
  assert.equal(blank.status, 201, blank.text);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page);
    const menu = await openTemplateMenu(page);
    const untitled = menu.getByRole("menuitem", { name: "无标题模板", exact: true });
    await until(async () => (await untitled.count()) >= 1, "无标题模板");
    assert.equal(await menu.getByRole("menuitem", { name: "无标题", exact: true }).count(), 0);
  } finally {
    await page.close();
  }
});

test("套用模板响应丢失后再点仍是同一页", async () => {
  const source = await createPage("幂等套用");
  await putBlocks(source.id, [
    {
      id: "idem-sentence",
      parentBlockId: null,
      sortKey: "a0",
      type: "paragraph",
      props: {},
      content: [{ type: "text", text: "幂等正文", styles: {} }],
      baseVersion: null,
    },
  ]);
  const saved = await api(`/api/pages/${source.id}/template`, {
    method: "POST",
    headers: { "Idempotency-Key": "apply-seed-once" },
    body: "{}",
  });
  assert.equal(saved.status, 201, saved.text);
  const before = await pageIds();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const keys = [];
  let lost = false;
  await page.route(/\/api\/pages$/, async (route) => {
    const request = route.request();
    if (request.method() !== "POST" || !(request.postData() ?? "").includes("templateId")) {
      await route.continue();
      return;
    }
    keys.push(await request.headerValue("idempotency-key"));
    if (!lost) {
      lost = true;
      await route.fetch();
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "INTERNAL", message: "lost" } }),
      });
      return;
    }
    await route.continue();
  });
  try {
    await openLibrary(page);
    await openTemplateMenu(page);
    await activate(page.getByRole("menuitem", { name: "幂等套用", exact: true }));
    await page.getByRole("alert").filter({ hasText: "没建成" }).waitFor();
    await activate(page.getByRole("menuitem", { name: "幂等套用", exact: true }));
    await until(async () => {
      const id = await hashId(page);
      return id !== "" && !before.includes(id);
    }, "套用后的页");
    const created = (await pageIds()).filter((id) => !before.includes(id));
    assert.equal(created.length, 1);
    assert.equal(keys.length, 2);
    assert.equal(typeof keys[0], "string");
    assert.notEqual(keys[0], "");
    assert.equal(keys[0], keys[1]);
    await page.getByText("幂等正文", { exact: true }).waitFor();
  } finally {
    await page.unroute(/\/api\/pages$/).catch(() => {});
    await page.close();
  }
});

test("空白模板响应丢失后再点仍是同一个模板", async () => {
  const before = await api("/api/templates?kind=page");
  assert.equal(before.status, 200, before.text);
  const beforeIds = before.body.templates.map((item) => item.id);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const keys = [];
  let lost = false;
  await page.route(/\/api\/templates$/, async (route) => {
    const request = route.request();
    const payload = request.postData() ?? "";
    if (request.method() !== "POST" || !payload.includes('"title":""')) {
      await route.continue();
      return;
    }
    keys.push(await request.headerValue("idempotency-key"));
    if (!lost) {
      lost = true;
      await route.fetch();
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "INTERNAL", message: "lost" } }),
      });
      return;
    }
    await route.continue();
  });
  try {
    await openLibrary(page);
    await openTemplateMenu(page);
    await activate(page.getByRole("menuitem", { name: "新建空白模板", exact: true }));
    await page.getByRole("alert").filter({ hasText: "没能新建模板" }).waitFor();
    await activate(page.getByRole("menuitem", { name: "新建空白模板", exact: true }));
    await until(() => page.getByText("这是模板，资料列表里不会出现", { exact: true }).isVisible(), "空白模板");
    const after = await api("/api/templates?kind=page");
    const created = after.body.templates.filter((item) => !beforeIds.includes(item.id) && item.title === "");
    assert.equal(created.length, 1);
    assert.equal(keys.length, 2);
    assert.equal(typeof keys[0], "string");
    assert.notEqual(keys[0], "");
    assert.equal(keys[0], keys[1]);
  } finally {
    await page.unroute(/\/api\/templates$/).catch(() => {});
    await page.close();
  }
});

test("存成模板连点只建一个模板", async () => {
  const source = await createPage("连点存成模板");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    window.__templatePosts = 0;
    window.fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (String(url).includes("/template")) {
        window.__templatePosts += 1;
      }
      return original(input, init);
    };
  });
  const keys = [];
  const pending = [];
  const templatePath = new RegExp(`/api/pages/${source.id}/template$`);
  await page.route(templatePath, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    keys.push(await route.request().headerValue("idempotency-key"));
    pending.push(route);
  });
  try {
    await openPage(page, source.id);
    await page.locator("main").getByRole("textbox", { name: "页面标题", exact: true }).focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    await page.getByRole("menu", { name: "块操作" }).waitFor();
    let label = "";
    for (let step = 0; step < 20; step += 1) {
      label = await page.evaluate(() => document.activeElement?.textContent ?? "");
      if (label.includes("存成模板")) {
        break;
      }
      await page.keyboard.press("ArrowDown");
    }
    assert.equal(label.includes("存成模板"), true, label);
    const posts = await page.evaluate(() => {
      const item = document.activeElement;
      item.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      item.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      return window.__templatePosts;
    });
    assert.equal(posts, 1);
    await until(() => pending.length >= 1, "存成模板请求");
    assert.equal(keys.length, 1);
    assert.equal(typeof keys[0], "string");
    assert.notEqual(keys[0], "");
    await pending[0].continue();
    await until(() => page.getByText("已存成模板", { exact: true }).isVisible(), "已存成模板");
    const listed = await api("/api/templates?kind=page");
    assert.equal(listed.body.templates.filter((item) => item.title === "连点存成模板").length, 1);
  } finally {
    for (const route of pending.splice(0)) {
      await route.continue().catch(() => {});
    }
    await page.unroute(templatePath).catch(() => {});
    await page.close();
  }
});

async function trashPageTemplates() {
  const listed = await api("/api/templates?kind=page");
  assert.equal(listed.status, 200, listed.text);
  assert.equal(listed.body.nextCursor, null);
  for (const item of listed.body.templates) {
    const removed = await api(`/api/pages/${item.id}`, { method: "DELETE" });
    assert.equal(removed.status, 200, removed.text);
  }
}

async function saveSentenceTemplate(title, sentence, key) {
  const source = await createPage(title);
  await putBlocks(source.id, [
    {
      id: `${key}-sentence`,
      parentBlockId: null,
      sortKey: "a0",
      type: "paragraph",
      props: {},
      content: [{ type: "text", text: sentence, styles: {} }],
      baseVersion: null,
    },
  ]);
  const saved = await api(`/api/pages/${source.id}/template`, {
    method: "POST",
    headers: { "Idempotency-Key": key },
    body: "{}",
  });
  assert.equal(saved.status, 201, saved.text);
  return source;
}

async function menuNodeStillFocused(node) {
  try {
    return await node.evaluate((element) => element.isConnected && element === document.activeElement);
  } catch {
    return false;
  }
}

test("模板刷新落在聚焦和 Enter 之间时焦点仍在原菜单项", async () => {
  await trashPageTemplates();
  const source = await saveSentenceTemplate("焦点仍在的模板", "焦点仍在的正文", "focus-hold-once");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  let release = () => {};
  try {
    await openLibrary(page);
    const first = await openTemplateMenu(page);
    await first.getByRole("menuitem", { name: "焦点仍在的模板", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await until(async () => (await page.getByRole("menu", { name: "从模板新建" }).count()) === 0, "菜单关闭");
    let holding = true;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    await page.route(/\/api\/templates\?kind=page/, async (route) => {
      if (holding) {
        holding = false;
        await held;
      }
      try {
        await route.continue();
      } catch {
        // 页面关掉时，扣住的刷新可能已经结束。
      }
    });
    await openTemplateMenu(page);
    const item = page.getByRole("menuitem", { name: "焦点仍在的模板", exact: true });
    await item.focus();
    const node = await item.elementHandle();
    assert.ok(node);
    const finished = page.waitForEvent("requestfinished", (request) => /\/api\/templates\?kind=page/.test(request.url()));
    release();
    await finished;
    await nextFrames(page);
    assert.equal(await menuNodeStillFocused(node), true, "刷新回来后焦点仍在原菜单项节点上");
    await activate(item);
    await until(async () => {
      const id = await hashId(page);
      return id !== "" && id !== source.id;
    }, "套用后的新页");
    await page.getByText("焦点仍在的正文", { exact: true }).waitFor();
  } finally {
    release();
    await page.unroute(/\/api\/templates\?kind=page/).catch(() => {});
    await page.close();
  }
});

test("视口从窄屏回到宽屏后焦点仍在原菜单项", async () => {
  await trashPageTemplates();
  await saveSentenceTemplate("视口仍在的模板", "视口仍在的正文", "viewport-node-once");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page);
    await page.setViewportSize({ width: 560, height: 800 });
    await sideSettled(page);
    const menu = await openTemplateMenu(page);
    const item = menu.getByRole("menuitem", { name: "视口仍在的模板", exact: true });
    await item.waitFor();
    await item.focus();
    const node = await item.elementHandle();
    assert.ok(node);
    await page.setViewportSize({ width: 1280, height: 800 });
    await nextFrames(page);
    assert.equal(await menuNodeStillFocused(node), true, "刷新回来后焦点仍在原菜单项节点上");
  } finally {
    await page.close();
  }
});

test("套用被拒绝后再点换一把幂等键", async () => {
  const source = await createPage("拒绝后换键");
  await putBlocks(source.id, [
    {
      id: "reject-sentence",
      parentBlockId: null,
      sortKey: "a0",
      type: "paragraph",
      props: {},
      content: [{ type: "text", text: "拒绝后的正文", styles: {} }],
      baseVersion: null,
    },
  ]);
  const saved = await api(`/api/pages/${source.id}/template`, {
    method: "POST",
    headers: { "Idempotency-Key": "reject-seed-once" },
    body: "{}",
  });
  assert.equal(saved.status, 201, saved.text);
  const before = await pageIds();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const keys = [];
  let rejected = false;
  await page.route(/\/api\/pages$/, async (route) => {
    const request = route.request();
    if (request.method() !== "POST" || !(request.postData() ?? "").includes("templateId")) {
      await route.continue();
      return;
    }
    keys.push(await request.headerValue("idempotency-key"));
    if (!rejected) {
      rejected = true;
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
    await activate(page.getByRole("menuitem", { name: "拒绝后换键", exact: true }));
    await page.getByRole("alert").filter({ hasText: "没建成" }).waitFor();
    await activate(page.getByRole("menuitem", { name: "拒绝后换键", exact: true }));
    await until(async () => {
      const id = await hashId(page);
      return id !== "" && !before.includes(id);
    }, "套用后的页");
    const created = (await pageIds()).filter((id) => !before.includes(id));
    assert.equal(created.length, 1);
    assert.equal(keys.length, 2);
    assert.equal(typeof keys[0], "string");
    assert.notEqual(keys[0], "");
    assert.notEqual(keys[0], keys[1]);
    await page.getByText("拒绝后的正文", { exact: true }).waitFor();
  } finally {
    await page.unroute(/\/api\/pages$/).catch(() => {});
    await page.close();
  }
});

test("模板刷新回来后焦点留在已经聚焦的后一项", async () => {
  await trashPageTemplates();
  await saveSentenceTemplate("刷新顺序甲", "顺序甲的正文", "order-a-once");
  await saveSentenceTemplate("刷新顺序乙", "顺序乙的正文", "order-b-once");
  const listed = await api("/api/templates?kind=page");
  assert.equal(listed.status, 200, listed.text);
  assert.equal(listed.body.nextCursor, null);
  const ordered = [...listed.body.templates].sort((left, right) => (left.id < right.id ? -1 : 1));
  assert.equal(ordered.length, 2);
  const later = ordered[1].title;
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  let release = () => {};
  try {
    await openLibrary(page);
    const first = await openTemplateMenu(page);
    await first.getByRole("menuitem", { name: later, exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await until(async () => (await page.getByRole("menu", { name: "从模板新建" }).count()) === 0, "菜单关闭");
    let holding = true;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    await page.route(/\/api\/templates\?kind=page/, async (route) => {
      if (holding) {
        holding = false;
        await held;
      }
      try {
        await route.continue();
      } catch {
        // 页面关掉时，扣住的刷新可能已经结束。
      }
    });
    await openTemplateMenu(page);
    const item = page.getByRole("menuitem", { name: later, exact: true });
    await item.focus();
    const node = await item.elementHandle();
    assert.ok(node);
    const finished = page.waitForEvent("requestfinished", (request) => /\/api\/templates\?kind=page/.test(request.url()));
    release();
    await finished;
    await nextFrames(page);
    assert.equal(await menuNodeStillFocused(node), true, "刷新回来后焦点仍在原菜单项节点上");
  } finally {
    release();
    await page.unroute(/\/api\/templates\?kind=page/).catch(() => {});
    await page.close();
  }
});

async function menuAlert(page) {
  const alert = page.getByRole("menu", { name: "从模板新建" }).getByRole("alert");
  await until(async () => (await alert.count()) === 1, "出现提示");
  return (await alert.innerText()).trim();
}

async function repeatWhileCreating(page, itemName, urlPart, bodyPart) {
  const item = page.getByRole("menuitem", { name: itemName, exact: true });
  await until(() => item.isVisible(), itemName);
  return item.evaluate(
    (button, match) => {
      const propsKey = Object.keys(button).find((key) => key.startsWith("__reactProps$"));
      const onClick = propsKey ? button[propsKey].onClick : null;
      if (typeof onClick !== "function") {
        throw new Error(`没有点到菜单项处理函数 ${Object.keys(button).join(",")}`);
      }
      const original = window.fetch.bind(window);
      let posts = 0;
      window.__createPosts = 0;
      window.fetch = (input, init = {}) => {
        const url = typeof input === "string" ? input : input.url;
        const body = typeof init.body === "string" ? init.body : "";
        if ((init.method ?? "GET") === "POST" && url.includes(match.urlPart) && body.includes(match.bodyPart)) {
          posts += 1;
          window.__createPosts = posts;
          if (posts === 1) {
            // 创建请求已经发出、这次渲染的 busy 仍是 false。再进一次处理函数，走上一击还在处理。
            onClick();
            return new Promise(() => {});
          }
        }
        return original(input, init);
      };
      onClick();
      return posts;
    },
    { urlPart, bodyPart },
  );
}

async function clickWhileBusy(page, itemName) {
  const item = page.getByRole("menuitem", { name: itemName, exact: true });
  await until(async () => item.isDisabled(), "按钮忙");
  await item.evaluate((button) => {
    const propsKey = Object.keys(button).find((key) => key.startsWith("__reactProps$"));
    const onClick = propsKey ? button[propsKey].onClick : null;
    if (typeof onClick !== "function") {
      throw new Error(`没有点到菜单项处理函数 ${Object.keys(button).join(",")}`);
    }
    // 忙的时候按钮是禁用的，普通点击进不去。这里走的是当前这次渲染里的处理函数。
    onClick();
  });
  await nextFrames(page);
}

test("连点时，忙和上一击还在处理的提示不一样", async () => {
  const source = await createPage("连点提示");
  const saved = await api(`/api/pages/${source.id}/template`, {
    method: "POST",
    headers: { "Idempotency-Key": "double-hint-once" },
    body: "{}",
  });
  assert.equal(saved.status, 201, saved.text);
  const applyPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(applyPage);
    await openTemplateMenu(applyPage);
    assert.equal(await repeatWhileCreating(applyPage, "连点提示", "/api/pages", "templateId"), 1);
    assert.equal(await menuAlert(applyPage), "上一次还在处理，稍后再试");
    await clickWhileBusy(applyPage, "连点提示");
    assert.equal(await menuAlert(applyPage), "正在新建，稍等一下");
    assert.equal(await applyPage.evaluate(() => window.__createPosts), 1);
    assert.equal(await applyPage.evaluate(() => location.hash), "#/library");
  } finally {
    await applyPage.close();
  }

  const blankPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(blankPage);
    await openTemplateMenu(blankPage);
    assert.equal(await repeatWhileCreating(blankPage, "新建空白模板", "/api/templates", '"title":""'), 1);
    assert.equal(await menuAlert(blankPage), "上一次还在处理，稍后再试");
    await clickWhileBusy(blankPage, "新建空白模板");
    assert.equal(await menuAlert(blankPage), "正在新建，稍等一下");
    assert.equal(await blankPage.evaluate(() => window.__createPosts), 1);
    assert.equal(await blankPage.evaluate(() => location.hash), "#/library");
  } finally {
    await blankPage.close();
  }
});

test("空白模板被拒绝后再点换一把幂等键，409 冲突后仍用原键", async () => {
  const before = await api("/api/templates?kind=page");
  assert.equal(before.status, 200, before.text);
  const beforeIds = before.body.templates.map((item) => item.id);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const keys = [];
  let step = 0;
  await page.route(/\/api\/templates$/, async (route) => {
    const request = route.request();
    const payload = request.postData() ?? "";
    if (request.method() !== "POST" || !payload.includes('"title":""')) {
      await route.continue();
      return;
    }
    keys.push(await request.headerValue("idempotency-key"));
    step += 1;
    if (step === 1) {
      await route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "VALIDATION_ERROR", message: "template" } }),
      });
      return;
    }
    if (step === 2) {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "CONFLICT", message: "Create key is in progress" } }),
      });
      return;
    }
    await route.continue();
  });
  try {
    await openLibrary(page);
    await openTemplateMenu(page);
    await activate(page.getByRole("menuitem", { name: "新建空白模板", exact: true }));
    await page.getByRole("alert").filter({ hasText: "没能新建模板" }).waitFor();
    await activate(page.getByRole("menuitem", { name: "新建空白模板", exact: true }));
    await page.getByRole("alert").filter({ hasText: "没能新建模板" }).waitFor();
    await activate(page.getByRole("menuitem", { name: "新建空白模板", exact: true }));
    await until(() => page.getByText("这是模板，资料列表里不会出现", { exact: true }).isVisible(), "空白模板");
    const after = await api("/api/templates?kind=page");
    const created = after.body.templates.filter((item) => !beforeIds.includes(item.id) && item.title === "");
    assert.equal(created.length, 1);
    assert.equal(keys.length, 3);
    assert.equal(typeof keys[0], "string");
    assert.notEqual(keys[0], "");
    assert.notEqual(keys[0], keys[1]);
    assert.equal(keys[1], keys[2]);
  } finally {
    await page.unroute(/\/api\/templates$/).catch(() => {});
    await page.close();
  }
});

test("存成模板上一击还在处理时再点会提示稍后再试", async () => {
  const source = await createPage("重复存成模板提示");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const pending = [];
  const templatePath = new RegExp(`/api/pages/${source.id}/template$`);
  await page.route(templatePath, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    pending.push(route);
  });
  try {
    await openPage(page, source.id);
    await page.locator("main").getByRole("textbox", { name: "页面标题", exact: true }).focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    await page.getByRole("menu", { name: "块操作" }).waitFor();
    for (let step = 0; step < 20; step += 1) {
      const label = await page.evaluate(() => document.activeElement?.textContent ?? "");
      if (label.includes("存成模板")) {
        break;
      }
      await page.keyboard.press("ArrowDown");
    }
    await page.evaluate(() => {
      const item = document.activeElement;
      item.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      item.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await nextFrames(page);
    assert.deepEqual(await page.locator("main").getByRole("alert").allInnerTexts(), ["上一次还在处理，稍后再试"]);
    await until(() => pending.length === 1, "存成模板请求");
    await pending[0].continue();
    await until(() => page.getByText("已存成模板", { exact: true }).isVisible(), "已存成模板");
  } finally {
    for (const route of pending.splice(0)) {
      await route.continue().catch(() => {});
    }
    await page.unroute(templatePath).catch(() => {});
    await page.close();
  }
});

test("套用模板遇到 409 冲突后再点仍用同一把幂等键", async () => {
  const source = await createPage("冲突后留键");
  await putBlocks(source.id, [
    {
      id: "conflict-sentence",
      parentBlockId: null,
      sortKey: "a0",
      type: "paragraph",
      props: {},
      content: [{ type: "text", text: "冲突后的正文", styles: {} }],
      baseVersion: null,
    },
  ]);
  const saved = await api(`/api/pages/${source.id}/template`, {
    method: "POST",
    headers: { "Idempotency-Key": "conflict-seed-once" },
    body: "{}",
  });
  assert.equal(saved.status, 201, saved.text);
  const before = await pageIds();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const keys = [];
  let conflicted = false;
  await page.route(/\/api\/pages$/, async (route) => {
    const request = route.request();
    if (request.method() !== "POST" || !(request.postData() ?? "").includes("templateId")) {
      await route.continue();
      return;
    }
    keys.push(await request.headerValue("idempotency-key"));
    if (!conflicted) {
      conflicted = true;
      await route.fetch();
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "CONFLICT", message: "Create key is in progress" } }),
      });
      return;
    }
    await route.continue();
  });
  try {
    await openLibrary(page);
    await openTemplateMenu(page);
    await activate(page.getByRole("menuitem", { name: "冲突后留键", exact: true }));
    await page.getByRole("alert").filter({ hasText: "没建成" }).waitFor();
    await activate(page.getByRole("menuitem", { name: "冲突后留键", exact: true }));
    await until(async () => {
      const id = await hashId(page);
      return id !== "" && !before.includes(id);
    }, "套用后的页");
    const created = (await pageIds()).filter((id) => !before.includes(id));
    assert.equal(created.length, 1);
    assert.equal(keys.length, 2);
    assert.equal(typeof keys[0], "string");
    assert.notEqual(keys[0], "");
    assert.equal(keys[0], keys[1]);
    await page.getByText("冲突后的正文", { exact: true }).waitFor();
  } finally {
    await page.unroute(/\/api\/pages$/).catch(() => {});
    await page.close();
  }
});




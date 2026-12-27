import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { launchBrowser } from "../scripts/browser.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";
import { createTestArtifactsDir, shouldKeepTestArtifacts } from "../scripts/test-helpers.mjs";

const shotDir = createTestArtifactsDir("insert-template-ui");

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

function paragraph(id, sortKey, value) {
  return {
    id,
    parentBlockId: null,
    sortKey,
    type: "paragraph",
    props: {},
    content: [{ type: "text", text: value, styles: {} }],
    baseVersion: null,
  };
}

async function createTemplate(title, text, id) {
  const created = await api("/api/templates", {
    method: "POST",
    body: JSON.stringify({ kind: "page", title, databaseId: null }),
  });
  assert.equal(created.status, 201, created.text);
  await putBlocks(created.body.pageId, [paragraph(id, "a0", text)]);
  return created.body;
}

async function openPage(page, id) {
  await page.goto(`${server.origin}/#/library/${encodeURIComponent(id)}`);
  await page.locator("main .bn-editor").waitFor();
}

async function openPageMenu(page) {
  await page.locator("main").getByRole("textbox", { name: "页面标题", exact: true }).focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  await page.getByLabel("搜索操作").waitFor();
}

async function openInsertMenu(page) {
  await openPageMenu(page);
  await page.getByLabel("搜索操作").fill("插入");
  const item = page.getByRole("menuitem", { name: "插入模板", exact: true });
  await item.waitFor();
  assert.equal(((await item.getAttribute("class")) ?? "").includes("primary"), false);
  await item.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu", { name: "插入模板" });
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

async function blockTexts(pageId) {
  const result = await api(`/api/pages/${pageId}/blocks?pageSize=50`);
  assert.equal(result.status, 200, result.text);
  return result.body.blocks
    .filter((item) => item.parentBlockId === null)
    .sort((left, right) => (left.sortKey < right.sortKey ? -1 : left.sortKey > right.sortKey ? 1 : left.id < right.id ? -1 : 1))
    .map((item) => JSON.stringify(item.content));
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

describe("插入模板界面", { concurrency: false }, () => {
  test("还没有模板时菜单写明插入模板", async () => {
    const created = await createPage("空菜单页");
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await openPage(page, created.id);
      assert.equal(await page.locator("main .primary").count(), 0);
      const menu = await openInsertMenu(page);
      await menu.getByText("插入模板", { exact: true }).waitFor();
      const empty = menu.getByText("还没有模板", { exact: true });
      await empty.waitFor();
      assert.equal(await menu.getByRole("menuitem").count(), 0);
    } finally {
      await page.close();
    }
  });

  test("页面菜单把模板插到末尾并能从历史撤回", async () => {
    await createTemplate("周报插入", "插进来的句子", "menu-insert-sentence");
    const target = await createPage("被插入的页");
    await putBlocks(target.id, [paragraph("menu-insert-head", "a0", "页首原句")]);
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await openPage(page, target.id);
      await page.getByText("页首原句", { exact: true }).waitFor();
      const menu = await openInsertMenu(page);
      const caption = menu.getByText("插入模板", { exact: true });
      await caption.waitFor();
      const choice = menu.getByRole("menuitem", { name: "周报插入", exact: true });
      await choice.focus();
      await page.keyboard.press("Enter");
      const status = page.locator("main").getByRole("status");
      await until(async () => (await status.innerText()).includes("已插入模板，加在页面末尾"), "末尾提示");
      await page.getByText("插进来的句子", { exact: true }).waitFor();
      await page.getByText("页首原句", { exact: true }).waitFor();
      const texts = await blockTexts(target.id);
      assert.equal(texts.some((item) => item.includes("页首原句")), true);
      assert.equal(texts.filter((item) => item.includes("插进来的句子")).length, 1);
      assert.equal(texts.at(-1).includes("插进来的句子"), true);
      const again = await openInsertMenu(page);
      await again.getByText("插入模板", { exact: true }).waitFor();
      await page.getByText("插进来的句子", { exact: true }).waitFor();
      await page.screenshot({ path: path.join(shotDir, "insert-template-1280.png") });
      await page.emulateMedia({ colorScheme: "dark" });
      await page.screenshot({ path: path.join(shotDir, "insert-template-dark.png") });
      await page.emulateMedia({ colorScheme: "light" });
      await page.setViewportSize({ width: 560, height: 800 });
      await sideSettled(page);
      await noHorizontalScroll(page);
      const item = again.getByRole("menuitem", { name: "周报插入", exact: true });
      const box = await item.boundingBox();
      assert.ok(box);
      assert.equal(box.x >= -1 && box.y >= -1 && box.x + box.width <= 561 && box.y + box.height <= 801, true);
      await item.click({ trial: true });
      const statusBox = await page.locator("main").getByRole("status").filter({ hasText: "已插入模板" }).boundingBox();
      const sentenceBox = await page.getByText("页首原句", { exact: true }).boundingBox();
      assert.ok(statusBox && sentenceBox);
      assert.equal(
        sentenceBox.y >= statusBox.y + statusBox.height + 8,
        true,
        `模板提示和页首原句只隔了 ${sentenceBox.y - (statusBox.y + statusBox.height)}`,
      );
      await page.screenshot({ path: path.join(shotDir, "insert-template-560.png") });
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.locator("main").getByRole("textbox", { name: "页面标题", exact: true }).focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Enter");
      const history = page.getByRole("dialog", { name: "历史" });
      await history.waitFor();
      const row = history.locator("li").filter({ hasText: "手动" });
      await row.first().waitFor();
      await row.first().getByRole("button", { name: "恢复这一版", exact: true }).click();
      const confirm = page.getByRole("dialog", { name: "恢复这一版" });
      await confirm.getByRole("button", { name: "恢复", exact: true }).click();
      await until(async () => (await page.getByText("插进来的句子", { exact: true }).count()) === 0, "撤回插入");
      await page.getByText("页首原句", { exact: true }).waitFor();
      const restored = await blockTexts(target.id);
      assert.equal(restored.some((item) => item.includes("插进来的句子")), false);
      assert.equal(restored.some((item) => item.includes("页首原句")), true);
    } finally {
      await page.close();
    }
  });

  test("斜杠模板插到光标后面", async () => {
    await createTemplate("斜杠模板", "斜杠插进来", "slash-insert-sentence");
    const target = await createPage("斜杠插入页");
    await putBlocks(target.id, [
      paragraph("slash-cursor", "a0", "光标这句"),
      paragraph("slash-tail", "a2", "后面这句"),
    ]);
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await openPage(page, target.id);
      await page.getByText("光标这句", { exact: true }).click();
      await page.keyboard.type("/模板");
      const suggestion = page.locator(".bn-suggestion-menu");
      await suggestion.getByText("模板", { exact: true }).waitFor();
      await page.keyboard.press("Enter");
      const menu = page.getByRole("menu", { name: "插入模板" });
      await menu.waitFor();
      const choice = menu.getByRole("menuitem", { name: "斜杠模板", exact: true });
      await choice.focus();
      await page.keyboard.press("Enter");
      const status = page.locator("main").getByRole("status");
      await until(async () => (await status.innerText()).trim() === "已插入模板", "已插入模板");
      assert.equal((await status.innerText()).includes("末尾"), false);
      await page.getByText("斜杠插进来", { exact: true }).waitFor();
      await page.getByText("光标这句", { exact: true }).waitFor();
      await page.getByText("后面这句", { exact: true }).waitFor();
      const texts = await blockTexts(target.id);
      const cursor = texts.findIndex((item) => item.includes("光标这句"));
      const inserted = texts.findIndex((item) => item.includes("斜杠插进来"));
      const tail = texts.findIndex((item) => item.includes("后面这句"));
      assert.equal(cursor >= 0 && inserted === cursor + 1 && tail === inserted + 1, true);
    } finally {
      await page.close();
    }
  });

  test("连点插入模板只出现一份", async () => {
    await createTemplate("连点模板", "只插一份", "dbl-insert-sentence");
    const target = await createPage("连点插入页");
    await putBlocks(target.id, [paragraph("dbl-head", "a0", "连点原句")]);
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await openPage(page, target.id);
      await page.getByText("连点原句", { exact: true }).waitFor();
      const menu = await openInsertMenu(page);
      const choice = menu.getByRole("menuitem", { name: "连点模板", exact: true });
      await choice.dblclick();
      await until(() => page.getByText("只插一份", { exact: true }).isVisible(), "只插一份");
      const texts = await blockTexts(target.id);
      assert.equal(texts.filter((item) => item.includes("只插一份")).length, 1);
    } finally {
      await page.close();
    }
  });

  test("连点插入模板时，忙和上一击还在处理的提示不一样", async () => {
    await createTemplate("连点提示模板", "连点提示句子", "hint-insert-sentence");
    const target = await createPage("连点提示页");
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await openPage(page, target.id);
      const menu = await openInsertMenu(page);
      const choice = menu.getByRole("menuitem", { name: "连点提示模板", exact: true });
      await choice.waitFor();
      const posts = await choice.evaluate((button) => {
        const propsKey = Object.keys(button).find((key) => key.startsWith("__reactProps$"));
        const onClick = propsKey ? button[propsKey].onClick : null;
        if (typeof onClick !== "function") {
          throw new Error("没有点到插入模板菜单项处理函数");
        }
        const original = window.fetch.bind(window);
        let count = 0;
        window.__insertPosts = 0;
        window.fetch = (input, init = {}) => {
          const url = typeof input === "string" ? input : input.url;
          if ((init.method ?? "GET") === "POST" && url.includes("/insert-template")) {
            count += 1;
            window.__insertPosts = count;
            if (count === 1) {
              onClick();
              return new Promise(() => {});
            }
          }
          return original(input, init);
        };
        onClick();
        return count;
      });
      assert.equal(posts, 1);
      await page.evaluate(
        () =>
          new Promise((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
          }),
      );
      assert.deepEqual(await page.locator("main").getByRole("alert").allInnerTexts(), ["上一次还在处理，稍后再试"]);
      await until(async () => choice.isDisabled(), "按钮忙");
      await choice.evaluate((button) => {
        const propsKey = Object.keys(button).find((key) => key.startsWith("__reactProps$"));
        button[propsKey].onClick();
      });
      await page.evaluate(
        () =>
          new Promise((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
          }),
      );
      assert.deepEqual(await page.locator("main").getByRole("alert").allInnerTexts(), ["正在插入，稍等一下"]);
      assert.equal(await page.evaluate(() => window.__insertPosts), 1);
    } finally {
      await page.close();
    }
  });
});

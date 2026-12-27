import assert from "node:assert/strict";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { launchBrowser } from "../scripts/browser.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";
import { createTestArtifactsDir, shouldKeepTestArtifacts } from "../scripts/test-helpers.mjs";

const shotDir = createTestArtifactsDir("csv-ui");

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

async function readDownload(download) {
  const file = path.join(tmpdir(), `wb-download-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  await download.saveAs(file);
  try {
    return await readFile(file, "utf8");
  } finally {
    await rm(file, { force: true });
  }
}

async function openDatabase(page, pageId) {
  await page.goto(`${server.origin}/#/library/${encodeURIComponent(pageId)}`);
  await page.getByRole("button", { name: "新建", exact: true }).waitFor();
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

describe("导入导出 CSV", { concurrency: false }, () => {
  test("导出 CSV 再导入，旧行还在", async () => {
    const created = await createPage("往返表");
    const database = await api("/api/databases", {
      method: "POST",
      body: JSON.stringify({ pageId: created.id, placement: "page" }),
    });
    assert.equal(database.status, 201, database.text);
    const row = await api(`/api/databases/${database.body.id}/rows`, {
      method: "POST",
      body: JSON.stringify({ title: "旧行" }),
    });
    assert.equal(row.status, 201, row.text);
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await openDatabase(page, created.id);
      await page.getByRole("link", { name: "旧行", exact: true }).waitFor();
      const exportButton = page.getByRole("button", { name: "导出 CSV", exact: true });
      const importButton = page.getByRole("button", { name: "导入 CSV", exact: true });
      await exportButton.waitFor();
      await importButton.waitFor();
      for (const button of [exportButton, importButton]) {
        const className = (await button.getAttribute("class")) ?? "";
        assert.equal(className.includes("ghost"), true);
        assert.equal(className.includes("primary"), false);
      }
      assert.equal(await page.locator("main .primary").count(), 1);
      assert.equal((await page.locator("main .primary").innerText()).trim(), "新建");
      await page.screenshot({ path: path.join(shotDir, "csv-1280.png") });
      await page.emulateMedia({ colorScheme: "dark" });
      await page.screenshot({ path: path.join(shotDir, "csv-dark.png") });
      await page.emulateMedia({ colorScheme: "light" });
      await page.setViewportSize({ width: 560, height: 800 });
      await sideSettled(page);
      await noHorizontalScroll(page);
      for (const button of [exportButton, importButton]) {
        const box = await button.boundingBox();
        assert.ok(box);
        assert.equal(box.x >= -1 && box.y >= -1 && box.x + box.width <= 561 && box.y + box.height <= 801, true);
      }
      await page.screenshot({ path: path.join(shotDir, "csv-560.png") });
      await page.setViewportSize({ width: 1280, height: 800 });
      await exportButton.focus();
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.keyboard.press("Enter"),
      ]);
      const csv = await readDownload(download);
      assert.equal(csv.includes("旧行"), true);
      assert.equal(csv.includes("标题"), true);
      await importButton.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: "导入 CSV" });
      await dialog.waitFor();
      await dialog.locator("input[type=file]").waitFor();
      const paste = dialog.getByLabel("粘贴 CSV");
      await paste.focus();
      await paste.fill("标题\r\n追加的一行\r\n");
      const submit = dialog.getByRole("button", { name: "导入", exact: true });
      assert.equal(((await submit.getAttribute("class")) ?? "").includes("primary"), false);
      await submit.focus();
      await page.keyboard.press("Enter");
      const status = page.getByRole("status").filter({ hasText: "已追加到这个库" });
      await until(async () => (await status.innerText()).trim() === "已追加到这个库", "已追加到这个库");
      await page.getByRole("link", { name: "旧行", exact: true }).waitFor();
      await page.getByRole("link", { name: "追加的一行", exact: true }).waitFor();
      const rows = await api(`/api/databases/${database.body.id}/rows?unfiltered=1`);
      assert.equal(rows.body.rows.some((item) => item.title === "旧行"), true);
      assert.equal(rows.body.rows.some((item) => item.title === "追加的一行"), true);
      assert.equal(rows.body.rows.length, 2);
    } finally {
      await page.close();
    }
  });

  test("未知列在对话框里显示没能导入", async () => {
    const created = await createPage("未知列表");
    const database = await api("/api/databases", {
      method: "POST",
      body: JSON.stringify({ pageId: created.id, placement: "page" }),
    });
    assert.equal(database.status, 201, database.text);
    const row = await api(`/api/databases/${database.body.id}/rows`, {
      method: "POST",
      body: JSON.stringify({ title: "留下" }),
    });
    assert.equal(row.status, 201, row.text);
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await openDatabase(page, created.id);
      await page.getByRole("link", { name: "留下", exact: true }).waitFor();
      await page.getByRole("button", { name: "导入 CSV", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "导入 CSV" });
      await dialog.locator("input[type=file]").setInputFiles({
        name: "bad.csv",
        mimeType: "text/csv",
        buffer: Buffer.from("标题,没有这列\r\n甲,1\r\n"),
      });
      await dialog.getByRole("button", { name: "导入", exact: true }).click();
      const alert = dialog.getByRole("alert");
      await until(async () => (await alert.innerText()).trim() === "没能导入", "没能导入");
      const rows = await api(`/api/databases/${database.body.id}/rows?unfiltered=1`);
      assert.deepEqual(rows.body.rows.map((item) => item.id), [row.body.id]);
    } finally {
      await page.close();
    }
  });

  test("连点导入 CSV 时，忙和上一击还在处理的提示不一样", async () => {
    const created = await createPage("连点导入表");
    const database = await api("/api/databases", {
      method: "POST",
      body: JSON.stringify({ pageId: created.id, placement: "page" }),
    });
    assert.equal(database.status, 201, database.text);
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await openDatabase(page, created.id);
      await page.getByRole("button", { name: "导入 CSV", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "导入 CSV" });
      await dialog.getByLabel("粘贴 CSV").fill("标题\r\n连点行\r\n");
      const submit = dialog.getByRole("button", { name: "导入", exact: true });
      const posts = await submit.evaluate((button) => {
        const propsKey = Object.keys(button).find((key) => key.startsWith("__reactProps$"));
        const onClick = propsKey ? button[propsKey].onClick : null;
        if (typeof onClick !== "function") {
          throw new Error("没有点到导入按钮处理函数");
        }
        const original = window.fetch.bind(window);
        let count = 0;
        window.__csvPosts = 0;
        window.fetch = (input, init = {}) => {
          const url = typeof input === "string" ? input : input.url;
          if ((init.method ?? "GET") === "POST" && url.includes("/csv")) {
            count += 1;
            window.__csvPosts = count;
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
      assert.deepEqual(await dialog.getByRole("alert").allInnerTexts(), ["上一次还在处理，稍后再试"]);
      await until(async () => submit.isDisabled(), "按钮忙");
      await submit.evaluate((button) => {
        const propsKey = Object.keys(button).find((key) => key.startsWith("__reactProps$"));
        button[propsKey].onClick();
      });
      await page.evaluate(
        () =>
          new Promise((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
          }),
      );
      assert.deepEqual(await dialog.getByRole("alert").allInnerTexts(), ["正在导入，稍等一下"]);
      assert.equal(await page.evaluate(() => window.__csvPosts), 1);
    } finally {
      await page.close();
    }
  });
});

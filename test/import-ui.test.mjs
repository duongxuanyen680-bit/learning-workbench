import assert from "node:assert/strict";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { launchBrowser } from "../scripts/browser.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";
import { createTestArtifactsDir, shouldKeepTestArtifacts } from "../scripts/test-helpers.mjs";

const shotDir = createTestArtifactsDir("import-ui");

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

async function openLibrary(page) {
  await page.goto(`${server.origin}/#/library`);
  await until(() => page.getByRole("heading", { level: 1, name: "资料", exact: true }).isVisible(), "资料");
  await until(async () => (await page.locator("main [role=status]").count()) === 0, "资料就绪");
}

async function openPage(page, id) {
  await page.goto(`${server.origin}/#/library/${encodeURIComponent(id)}`);
  await page.locator("main .bn-editor").waitFor();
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

async function nodeCounts(page) {
  return page.evaluate(() => ({
    scripts: document.querySelectorAll("script").length,
    images: document.querySelectorAll("img").length,
  }));
}

async function openPageMenu(page) {
  await page.locator("main").getByRole("textbox", { name: "页面标题", exact: true }).focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  await page.getByLabel("搜索操作").waitFor();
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

describe("导入导出界面", { concurrency: false }, () => {
  test("键盘导出 Markdown 再导入，新页能看见原来的句子", async () => {
    const source = await createPage("导出页");
    await putBlocks(source.id, [paragraph("export-sentence", "a0", "原来的句子")]);
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await openPage(page, source.id);
      await page.getByText("原来的句子", { exact: true }).waitFor();
      assert.equal(await page.locator("main .primary").count(), 0);
      await openPageMenu(page);
      await page.getByLabel("搜索操作").fill("导出");
      const item = page.getByRole("menuitem", { name: "导出 Markdown", exact: true });
      await item.waitFor();
      assert.equal(((await item.getAttribute("class")) ?? "").includes("primary"), false);
      await page.screenshot({ path: path.join(shotDir, "export-md-1280.png") });
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        item.focus().then(() => page.keyboard.press("Enter")),
      ]);
      const markdown = await readDownload(download);
      assert.equal(markdown.includes("# 导出页"), true);
      assert.equal(markdown.includes("原来的句子"), true);

      await openLibrary(page);
      const opener = page.getByRole("button", { name: "导入 Markdown", exact: true });
      await opener.waitFor();
      const openerClass = (await opener.getAttribute("class")) ?? "";
      assert.equal(openerClass.includes("ghost"), true);
      assert.equal(openerClass.includes("primary"), false);
      const box = await opener.boundingBox();
      assert.ok(box);
      assert.equal(box.width >= 40 && box.height >= 40, true);
      assert.equal(await page.locator("main .primary").count(), 1);
      assert.equal((await page.locator("main .primary").innerText()).trim(), "新建页面");
      await opener.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: "导入 Markdown" });
      await dialog.waitFor();
      await dialog.locator("input[type=file]").waitFor();
      const paste = dialog.getByLabel("粘贴 Markdown");
      await paste.focus();
      await paste.fill(markdown);
      const submit = dialog.getByRole("button", { name: "导入", exact: true });
      assert.equal(((await submit.getAttribute("class")) ?? "").includes("primary"), false);
      await submit.focus();
      await page.keyboard.press("Enter");
      const status = dialog.getByRole("status");
      await until(async () => (await status.innerText()).trim() === "已建成新页面", "已建成新页面");
      await dialog.getByText("原来的句子").waitFor();
      await page.screenshot({ path: path.join(shotDir, "import-md-1280.png") });
      await page.emulateMedia({ colorScheme: "dark" });
      await page.screenshot({ path: path.join(shotDir, "import-md-dark.png") });
      await page.emulateMedia({ colorScheme: "light" });
      await page.setViewportSize({ width: 560, height: 800 });
      await sideSettled(page);
      await noHorizontalScroll(page);
      const narrow = await dialog.boundingBox();
      assert.ok(narrow);
      assert.equal(narrow.x >= -1 && narrow.x + narrow.width <= 561, true);
      await page.screenshot({ path: path.join(shotDir, "import-md-560.png") });
      assert.equal(await page.locator(".primary").count(), 1);
      const open = dialog.getByRole("link", { name: "打开页面", exact: true });
      await open.focus();
      await page.keyboard.press("Enter");
      await page.locator("main .bn-editor").getByText("原来的句子", { exact: true }).waitFor();
      const opened = await page.evaluate(() => decodeURIComponent(window.location.hash.slice("#/library/".length)));
      assert.notEqual(opened, source.id);
      const listed = await api("/api/pages");
      assert.equal(listed.body.pages.filter((item) => item.title === "导出页").length, 2);
    } finally {
      await page.close();
    }
  });

  test("导入失败时对话框出现没能导入", async () => {
    const before = await api("/api/pages");
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await openLibrary(page);
      await page.getByRole("button", { name: "导入 Markdown", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "导入 Markdown" });
      await dialog.locator("input[type=file]").setInputFiles({
        name: "huge.md",
        mimeType: "text/markdown",
        buffer: Buffer.from("a".repeat(1_000_001)),
      });
      await dialog.getByRole("button", { name: "导入", exact: true }).click();
      const alert = dialog.getByRole("alert");
      await until(async () => (await alert.innerText()).trim() === "没能导入", "没能导入");
      const after = await api("/api/pages");
      assert.equal(after.body.pages.length, before.body.pages.length);
    } finally {
      await page.close();
    }
  });

  test("导入脚本和图片标签后页面没有新增节点", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await openLibrary(page);
      const before = await nodeCounts(page);
      await page.getByRole("button", { name: "导入 Markdown", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "导入 Markdown" });
      const markdown = "# 危险\n\n<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n";
      await dialog.locator("input[type=file]").setInputFiles({
        name: "danger.md",
        mimeType: "text/markdown",
        buffer: Buffer.from(markdown),
      });
      await dialog.getByRole("button", { name: "导入", exact: true }).click();
      await until(async () => (await dialog.getByRole("status").innerText()).trim() === "已建成新页面", "已建成新页面");
      await dialog.getByRole("link", { name: "打开页面", exact: true }).click();
      await page.locator("main .bn-editor").waitFor();
      await page.getByText("<script>alert(1)</script>", { exact: true }).waitFor();
      await page.getByText("<img src=x onerror=alert(1)>", { exact: true }).waitFor();
      const after = await nodeCounts(page);
      assert.equal(after.scripts, before.scripts);
      assert.equal(after.images, before.images);
      const html = await page.locator("main").innerHTML();
      assert.equal(html.includes("<script"), false);
      assert.equal(html.includes("<img"), false);
    } finally {
      await page.close();
    }
  });

  test("导入五十块后句子在两秒内出现", async () => {
    let markdown = "# 五十块\n\n五十块里的第一句\n";
    for (let index = 0; index < 49; index += 1) {
      markdown += `\n第${index}句\n`;
    }
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await openLibrary(page);
      await page.getByRole("button", { name: "导入 Markdown", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "导入 Markdown" });
      await dialog.getByLabel("粘贴 Markdown").fill(markdown);
      const started = performance.now();
      await dialog.getByRole("button", { name: "导入", exact: true }).click();
      let opened = false;
      await until(async () => {
        const sentence = page.locator("main .bn-editor").getByText("五十块里的第一句", { exact: true });
        if (await sentence.isVisible().catch(() => false)) {
          return true;
        }
        if (!opened) {
          const link = page.getByRole("link", { name: "打开页面", exact: true });
          if (await link.isVisible().catch(() => false)) {
            opened = true;
            await link.click();
          }
        }
        return false;
      }, "五十块里的第一句", 2000);
      assert.equal(performance.now() - started < 2000, true);
    } finally {
      await page.close();
    }
  });

  test("连点导入时，忙和上一击还在处理的提示不一样", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await openLibrary(page);
      await page.getByRole("button", { name: "导入 Markdown", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "导入 Markdown" });
      await dialog.getByLabel("粘贴 Markdown").fill("# 连点导入\n\n第一句\n");
      const submit = dialog.getByRole("button", { name: "导入", exact: true });
      const posts = await submit.evaluate((button) => {
        const propsKey = Object.keys(button).find((key) => key.startsWith("__reactProps$"));
        const onClick = propsKey ? button[propsKey].onClick : null;
        if (typeof onClick !== "function") {
          throw new Error("没有点到导入按钮处理函数");
        }
        const original = window.fetch.bind(window);
        let count = 0;
        window.__importPosts = 0;
        window.fetch = (input, init = {}) => {
          const url = typeof input === "string" ? input : input.url;
          if ((init.method ?? "GET") === "POST" && url.includes("/api/pages/import")) {
            count += 1;
            window.__importPosts = count;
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
      assert.equal(await page.evaluate(() => window.__importPosts), 1);
    } finally {
      await page.close();
    }
  });
});

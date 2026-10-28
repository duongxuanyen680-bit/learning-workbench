import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "../scripts/browser.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const shotDir = path.join(root, "qa");
const workerDir = path.join(root, "worker");
const wranglerBin = path.join(root, "node_modules", ".bin", "wrangler");
const LIMIT_BYTES = 20 * 1024 * 1024;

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

async function openLibrary(page) {
  await page.goto(`${server.origin}/#/library`);
  await until(() => page.getByRole("heading", { level: 1, name: "资料", exact: true }).isVisible(), "资料");
  await until(async () => (await page.locator("main [role=status]").count()) === 0, "资料就绪");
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

async function inView(locator, width) {
  const box = await locator.boundingBox();
  assert.ok(box);
  assert.equal(box.x >= -1, true);
  assert.equal(box.y >= -1, true);
  assert.equal(box.x + box.width <= width + 1, true);
  assert.equal(box.height >= 24, true);
  return box;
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

describe("工作区导出界面", { concurrency: false }, () => {
  test("键盘导出工作区，窄屏和深色仍能看见按钮", async () => {
    await createPage("课堂笔记");
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await openLibrary(page);
      const button = page.getByRole("button", { name: "导出工作区", exact: true });
      await button.waitFor();
      const buttonClass = (await button.getAttribute("class")) ?? "";
      assert.equal(buttonClass.includes("ghost"), true);
      assert.equal(buttonClass.includes("primary"), false);
      assert.equal(await page.locator(".primary").count(), 1);
      assert.equal((await page.locator(".primary").innerText()).trim(), "新建页面");
      await page.screenshot({ path: path.join(shotDir, "zip-1280.png") });
      await page.emulateMedia({ colorScheme: "dark" });
      await page.screenshot({ path: path.join(shotDir, "zip-dark.png") });
      await page.emulateMedia({ colorScheme: "light" });
      await page.setViewportSize({ width: 560, height: 800 });
      await sideSettled(page);
      await noHorizontalScroll(page);
      await inView(button, 560);
      await page.screenshot({ path: path.join(shotDir, "zip-560.png") });
      await page.setViewportSize({ width: 1280, height: 800 });
      const [download] = await Promise.all([page.waitForEvent("download"), button.focus().then(() => page.keyboard.press("Enter"))]);
      assert.equal(download.suggestedFilename(), "workbench.zip");
      await download.cancel();
    } finally {
      await page.close();
    }
  });

  test("工作区太大时能看见说明和只导出文字", async () => {
    const created = await createPage("阅读摘录");
    const payload = Buffer.from("x");
    const reserved = await api("/api/files", {
      method: "POST",
      body: JSON.stringify({
        name: "notes.txt",
        contentType: "text/plain",
        byteCount: payload.byteLength,
        pageId: created.id,
      }),
    });
    assert.equal(reserved.status, 201, reserved.text);
    const uploadPath = reserved.body.uploadPath;
    const fileId = reserved.body.id;
    assert.equal(typeof uploadPath, "string");
    assert.equal(typeof fileId, "string");
    assert.equal(/^[A-Za-z0-9_-]{1,80}$/.test(fileId), true);
    const put = await fetch(`${server.origin}${uploadPath}`, { method: "PUT", body: payload });
    assert.equal(put.status, 200, await put.text());
    await server.pause();
    execFileSync(
      wranglerBin,
      [
        "d1",
        "execute",
        "workbench",
        "--local",
        "--persist-to",
        server.persistDir,
        "--command",
        `UPDATE files SET byte_count = ${LIMIT_BYTES + 1} WHERE user_id = 'usr_default' AND id = '${fileId}'`,
        "-c",
        "wrangler.jsonc",
      ],
      { cwd: workerDir, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" }, stdio: "pipe" },
    );
    await server.resume();
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await openLibrary(page);
      const button = page.getByRole("button", { name: "导出工作区", exact: true });
      await button.focus();
      await page.keyboard.press("Enter");
      const alert = page.getByRole("alert");
      await until(async () => (await alert.innerText()).includes("工作区太大，没能打包"), "超限说明");
      const textOnly = page.getByRole("button", { name: "只导出文字", exact: true });
      await textOnly.waitFor();
      assert.equal(((await textOnly.getAttribute("class")) ?? "").includes("primary"), false);
      assert.equal(await page.locator(".primary").count(), 1);
      assert.equal((await page.locator(".primary").innerText()).trim(), "新建页面");
      const textOnlyStyle = await textOnly.evaluate((element) => {
        const style = getComputedStyle(element);
        const probe = document.createElement("div");
        probe.style.background = "var(--hover)";
        probe.style.border = "1px solid var(--line)";
        probe.style.position = "absolute";
        probe.style.left = "-9999px";
        document.body.appendChild(probe);
        const expected = getComputedStyle(probe);
        const result = {
          backgroundColor: style.backgroundColor,
          expectedBackground: expected.backgroundColor,
          borderTopWidth: style.borderTopWidth,
          borderTopColor: style.borderTopColor,
          expectedBorderColor: expected.borderTopColor,
          borderRadius: style.borderTopLeftRadius,
          minHeight: Number.parseFloat(style.minHeight),
          fontSize: style.fontSize,
        };
        probe.remove();
        return result;
      });
      assert.equal(textOnlyStyle.backgroundColor, textOnlyStyle.expectedBackground);
      assert.equal(textOnlyStyle.borderTopWidth, "1px");
      assert.equal(textOnlyStyle.borderTopColor, textOnlyStyle.expectedBorderColor);
      assert.equal(textOnlyStyle.borderRadius, "8px");
      assert.equal(textOnlyStyle.minHeight >= 40, true);
      assert.equal(textOnlyStyle.fontSize, "15px");
      await page.screenshot({ path: path.join(shotDir, "zip-too-big-1280.png") });
      await page.setViewportSize({ width: 560, height: 800 });
      await sideSettled(page);
      await noHorizontalScroll(page);
      await inView(button, 560);
      await inView(textOnly, 560);
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        textOnly.focus().then(() => page.keyboard.press("Enter")),
      ]);
      assert.equal(download.suggestedFilename(), "workbench.zip");
      await download.cancel();
    } finally {
      await page.close();
    }
  });
});

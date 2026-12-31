import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { after } from "node:test";
import { launchBrowser } from "../../scripts/browser.mjs";
import { startLocalWorker } from "../../scripts/local-worker.mjs";
import { createTestArtifactsDir, shouldKeepTestArtifacts } from "../../scripts/test-helpers.mjs";
import { readResponse, recordsFor, USER_HEADER } from "./records.mjs";
import { until } from "./wait.mjs";

/** 等窄屏的侧栏收起，并等切页动画停下，此后量到的尺寸才稳定。 */
export async function sideSettled(page) {
  await until(
    () => page.locator("nav.side").evaluate((node) => getComputedStyle(node).visibility === "hidden"),
    "窄屏侧栏收起",
  );
  await page.evaluate(() => Promise.all(document.getAnimations().map((item) => item.finished.catch(() => undefined))));
}

export async function noHorizontalScroll(page) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), true);
}

/** 控件完整落在给定宽度内，高度足够点按。 */
export async function inView(locator, width) {
  const box = await locator.boundingBox();
  assert.ok(box);
  assert.equal(box.x >= -1 && box.y >= -1, true);
  assert.equal(box.x + box.width <= width + 1, true);
  assert.equal(box.height >= 24, true);
  return box;
}

/** 用键盘在当前菜单里走到含 name 的一项并确认。 */
export async function chooseMenu(page, name) {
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

/** 从页面标题用键盘打开页面菜单。 */
export async function openPageMenu(page) {
  await page.locator("main").getByRole("textbox", { name: "页面标题", exact: true }).focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  await page.getByLabel("搜索操作").waitFor();
}

/** PDF 预览的画布上有深于背景的内容。画布还没出现时为 false。 */
export async function canvasHasInk(page) {
  const canvas = page.locator(".pdf-view canvas");
  if ((await canvas.count()) === 0) return false;
  return canvas.evaluate((node) => {
    if (node.width === 0 || node.height === 0) return false;
    const data = node.getContext("2d").getImageData(0, 0, node.width, node.height).data;
    for (let index = 0; index < data.length; index += 4) {
      if (data[index + 3] > 8 && (data[index] < 250 || data[index + 1] < 250 || data[index + 2] < 250)) return true;
    }
    return false;
  });
}

export async function readDownload(download) {
  return readFile(await download.path(), "utf8");
}

/**
 * 为一个测试文件启动服务和浏览器，文件里的用例都结束后关闭。
 * 建数据的函数以 user 的身份执行，省略时是默认用户。shotDir 存截图，默认用后即删。
 */
export async function openUi(label, { user = null } = {}) {
  const server = await startLocalWorker();
  const browser = await launchBrowser();
  const shotDir = createTestArtifactsDir(label);
  after(async () => {
    await browser.close();
    await server.stop();
    if (!shouldKeepTestArtifacts()) await rm(shotDir, { recursive: true, force: true });
  });

  async function send(asUser, pathname, options = {}) {
    const headers = new Headers(options.headers);
    if (asUser) headers.set(USER_HEADER, asUser);
    if (typeof options.body === "string" && !headers.has("content-type")) headers.set("content-type", "application/json");
    return readResponse(await fetch(server.origin + pathname, { ...options, headers }));
  }

  const records = recordsFor(user, send);

  async function goto(page, id) {
    await page.goto(`${server.origin}/#/library/${encodeURIComponent(id)}`);
  }

  return {
    server,
    browser,
    shotDir,
    api: (pathname, options) => send(user, pathname, options),
    ...records,
    createPage: (title, parentId = null) => records.createPage({ title, icon: null, parentId }),
    /** 打开笔记页，等编辑器就绪。 */
    async openPage(page, id) {
      await goto(page, id);
      await page.locator("main .bn-editor").waitFor();
    },
    /** 打开整页数据库。 */
    async openDatabasePage(page, id) {
      await goto(page, id);
      await page.locator("main").waitFor();
    },
    /** 打开资料页，等列表读完。 */
    async openLibrary(page) {
      await page.goto(`${server.origin}/#/library`);
      await page.getByRole("heading", { level: 1, name: "资料", exact: true }).waitFor();
      await until(async () => (await page.locator("main [role=status]").count()) === 0, "资料就绪");
    },
    /** 等界面显示已保存，并且接口读到的正文包含每一段文字。 */
    async waitSaved(page, pageId, parts) {
      await until(async () => {
        if ((await page.getByText("已保存", { exact: true }).count()) === 0) return false;
        const text = JSON.stringify(await records.getBlocks(pageId));
        return parts.every((part) => text.includes(part));
      }, `已保存 ${parts.join("、")}`);
    },
  };
}

/** 用键盘触发控件：聚焦后按回车。 */
export async function activate(locator) {
  await locator.focus();
  await locator.page().keyboard.press("Enter");
}

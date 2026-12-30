import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { launchBrowser } from "../scripts/browser.mjs";
import { queryLocalSql } from "../scripts/local-sql.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";
import { TEXT_WORD, brokenPdf, scannedPdf, textPdf } from "../scripts/pdf-text-fixture.mjs";
import { createTestArtifactsDir, shouldKeepTestArtifacts } from "../scripts/test-helpers.mjs";

const shotDir = createTestArtifactsDir("pdf-text-ui");
const LOCAL_PROTOCOLS = new Set(["blob:", "data:", "about:"]);
const CHROMIUM_140 = process.env.CHROMIUM_140_EXECUTABLE || null;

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

async function api(pathname, options = {}) {
  const response = await fetch(`${server.origin}${pathname}`, options);
  const text = await response.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { status: response.status, text, body };
}

async function createPage(title) {
  const result = await api("/api/pages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title, icon: null, parentId: null }),
  });
  assert.equal(result.status, 201, result.text);
  return result.body;
}

async function getBlocks(pageId) {
  const response = await api(`/api/pages/${pageId}/blocks?pageSize=50`);
  assert.equal(response.status, 200, response.text);
  return response.body.blocks;
}

async function textState(fileId) {
  return api(`/api/files/${fileId}/text`);
}

function d1(sql) {
  queryLocalSql(server.persistDir, sql);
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

function isLocal(url) {
  if (LOCAL_PROTOCOLS.has(url.protocol)) {
    return true;
  }
  return url.host === new URL(server.origin).host;
}

async function openPage(holdTextPost, targetBrowser = browser) {
  const leaked = [];
  const page = await targetBrowser.newPage({ viewport: { width: 1280, height: 800 } });
  let releaseHold = () => {};
  const hold = new Promise((resolve) => {
    releaseHold = resolve;
  });
  if (!holdTextPost) {
    releaseHold();
  }
  const posts = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "POST" && /\/api\/files\/[^/]+\/text$/.test(url.pathname)) {
      posts.push(request.postData() ?? "");
    }
  });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (!isLocal(url)) {
      leaked.push(url.href);
      await route.abort();
      return;
    }
    if (holdTextPost && route.request().method() === "POST" && /\/api\/files\/[^/]+\/text$/.test(url.pathname)) {
      await hold;
    }
    await route.continue();
  });
  return {
    page,
    leaked,
    posts,
    releaseHold,
    async close() {
      releaseHold();
      if (!page.isClosed()) {
        await page.close();
      }
    },
  };
}

async function sendFiles(page, files) {
  const prevented = await page.locator(".page-editor").evaluate((element, payload) => {
    const transfer = new DataTransfer();
    for (const item of payload) {
      transfer.items.add(new File([Uint8Array.from(item.bytes)], item.name, { type: item.type }));
    }
    const over = new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: transfer });
    if (!over.dataTransfer) {
      Object.defineProperty(over, "dataTransfer", { value: transfer });
    }
    element.dispatchEvent(over);
    const drop = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer });
    if (!drop.dataTransfer) {
      Object.defineProperty(drop, "dataTransfer", { value: transfer });
    }
    element.dispatchEvent(drop);
    return drop.defaultPrevented;
  }, files.map((file) => ({ name: file.name, type: "application/pdf", bytes: [...file.bytes] })));
  assert.equal(prevented, true);
}

async function openEditor(page, id) {
  await page.goto(`${server.origin}/#/library/${encodeURIComponent(id)}`);
  await page.locator(".bn-editor").waitFor();
}

function statusNote(page, sentence) {
  return page.locator("[role=status]").filter({ hasText: sentence });
}

async function shot(page, name) {
  await page.screenshot({ path: path.join(shotDir, name) });
}

async function canvasHasInk(page) {
  const canvas = page.locator(".pdf-view canvas");
  if ((await canvas.count()) === 0) {
    return false;
  }
  return canvas.evaluate((canvas) => {
    if (!(canvas instanceof HTMLCanvasElement) || canvas.width === 0 || canvas.height === 0) {
      return false;
    }
    const data = canvas.getContext("2d")?.getImageData(0, 0, canvas.width, canvas.height).data;
    if (!data) {
      return false;
    }
    for (let index = 0; index < data.length; index += 4) {
      const alpha = data[index + 3] ?? 0;
      const red = data[index] ?? 255;
      const green = data[index + 1] ?? 255;
      const blue = data[index + 2] ?? 255;
      if (alpha > 8 && (red < 250 || green < 250 || blue < 250)) {
        return true;
      }
    }
    return false;
  });
}

async function assertMutedCaption(note) {
  const size = await note.evaluate((element) => getComputedStyle(element).fontSize);
  assert.equal(size, "12px");
  const muted = await note.evaluate((element) => {
    const probe = document.createElement("span");
    probe.style.color = "var(--muted)";
    document.body.appendChild(probe);
    const expected = getComputedStyle(probe).color;
    probe.remove();
    return getComputedStyle(element).color === expected;
  });
  assert.equal(muted, true);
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

describe("pdf text ui", { concurrency: false }, () => {
  test("带文字的 PDF 抽完后能搜到夹具里的词，说明在文件名旁边", async () => {
    const created = await createPage("抽文本页");
    const session = await openPage(true);
    const { page, leaked } = session;
    try {
      await openEditor(page, created.id);
      await sendFiles(page, [{ name: "青石.pdf", bytes: textPdf(1) }]);
      const note = statusNote(page, "这份 PDF 的文字还没进搜索");
      await until(async () => (await note.count()) === 1 && (await note.innerText()).includes("青石.pdf"), "还没进搜索");
      await assertMutedCaption(note);
      await until(() => canvasHasInk(page), "pdf 画面");
      await shot(page, "pdf-pending-1280.png");
      session.releaseHold();
      await until(async () => (await statusNote(page, "这份 PDF 的文字还没进搜索").count()) === 0, "说明消失");

      await page.keyboard.press("Control+k");
      const dialog = page.getByRole("dialog", { name: "搜索" });
      await dialog.waitFor();
      await dialog.getByLabel("搜索").fill(TEXT_WORD);
      const option = dialog.getByRole("option", { name: new RegExp(TEXT_WORD) });
      await option.waitFor();
      const href = await option.getAttribute("href");
      assert.ok(href && href.startsWith("#/files/"));
      await shot(page, "pdf-search-1280.png");
      await page.emulateMedia({ colorScheme: "dark" });
      await shot(page, "pdf-search-dark.png");
      await page.emulateMedia({ colorScheme: "light" });
      await page.setViewportSize({ width: 560, height: 800 });
      await sideSettled(page);
      await noHorizontalScroll(page);
      await inView(dialog, 560);
      await shot(page, "pdf-search-560.png");
      await page.setViewportSize({ width: 1280, height: 800 });
      await option.click();
      await until(async () => page.url().includes("#/files/"), "打开文件");
      await page.getByRole("cell", { name: /青石\.pdf/ }).waitFor();
      assert.deepEqual(leaked, []);
    } finally {
      await session.close();
    }
  });

  test("搜索框打开时完成 PDF 索引，无需重输关键词即可看到新文件", async () => {
    const created = await createPage("索引中搜索");
    const session = await openPage(true);
    const { page, leaked } = session;
    try {
      await openEditor(page, created.id);
      const name = "新讲义.pdf";
      await sendFiles(page, [{ name, bytes: textPdf(1) }]);
      const fileId = await untilFile(created.id, name);
      await until(() => canvasHasInk(page), "PDF 已经显示");
      await page.keyboard.press("Control+k");
      const dialog = page.getByRole("dialog", { name: "搜索" });
      const input = dialog.getByLabel("搜索");
      const searched = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/search");
      await input.fill(TEXT_WORD);
      await searched;
      await dialog.getByText("正在搜索", { exact: true }).waitFor({ state: "hidden" });
      const result = dialog.locator(`[role="option"][href="#/files/${fileId}"]`);
      assert.equal(await result.count(), 0);
      session.releaseHold();
      await until(async () => (await textState(fileId)).body?.state === "done", "PDF 已索引");
      await until(async () => (await result.count()) === 1, "现有搜索未显示新索引的 PDF");
      assert.equal(await input.inputValue(), TEXT_WORD);
      assert.deepEqual(leaked, []);
    } finally {
      await session.close();
    }
  });

  test("没有文字层时显示扫描件，暂不能搜索", async () => {
    const created = await createPage("扫描页");
    const session = await openPage(false);
    const { page, leaked } = session;
    try {
      await openEditor(page, created.id);
      await sendFiles(page, [{ name: "扫描页.pdf", bytes: scannedPdf() }]);
      const note = statusNote(page, "扫描件，暂不能搜索");
      await until(async () => (await note.count()) === 1 && (await note.innerText()).includes("扫描页.pdf"), "扫描件说明");
      await assertMutedCaption(note);
      await until(() => canvasHasInk(page), "扫描件画面");
      await shot(page, "pdf-scanned-1280.png");
      const fileId = await untilFile(created.id, "扫描页.pdf");
      await until(async () => (await textState(fileId)).body?.state === "scanned", "状态是扫描件");
      await page.keyboard.press("Control+k");
      const dialog = page.getByRole("dialog", { name: "搜索" });
      await dialog.getByLabel("搜索").fill("扫描页.pdf");
      const option = dialog.getByRole("option", { name: "扫描页.pdf", exact: true });
      await option.waitFor();
      assert.deepEqual(leaked, []);
    } finally {
      await session.close();
    }
  });

  test("损坏的 PDF 记失败，界面可重试，搜索里没有半截文字", async () => {
    const created = await createPage("坏页");
    const session = await openPage(false);
    const { page, leaked, posts } = session;
    try {
      await openEditor(page, created.id);
      await sendFiles(page, [{ name: "坏页.pdf", bytes: brokenPdf() }]);
      const alert = page.getByRole("alert").filter({ hasText: "没能显示 PDF" });
      await alert.waitFor();
      await alert.getByRole("link", { name: "下载", exact: true }).waitFor();
      const note = statusNote(page, "未抽取，可重试");
      await until(async () => (await note.count()) === 1 && (await note.innerText()).includes("坏页.pdf"), "失败说明");
      await assertMutedCaption(note);
      const retry = note.getByRole("button", { name: "重试", exact: true });
      await retry.waitFor();
      const buttonClass = (await retry.getAttribute("class")) ?? "";
      assert.equal(buttonClass.includes("primary"), false);
      const box = await retry.boundingBox();
      assert.ok(box && box.height >= 40);
      const fileId = await untilFile(created.id, "坏页.pdf");
      await until(async () => (await textState(fileId)).body?.state === "failed", "状态是失败");
      const named = await api(`/api/search?q=${encodeURIComponent("坏页.pdf")}`);
      assert.equal(named.status, 200, named.text);
      const hit = named.body.results.find((item) => item.kind === "file" && item.id === fileId);
      assert.ok(hit);
      assert.equal(hit.title, "坏页.pdf");
      const partial = await api(`/api/search?q=${encodeURIComponent("broken")}`);
      assert.equal(partial.body.results.some((item) => item.id === fileId), false);
      const before = posts.length;
      await retry.click();
      await until(() => posts.length > before, "再提交一次失败");
      assert.equal((await textState(fileId)).body?.state, "failed");
      await shot(page, "pdf-failed-1280.png");
      assert.deepEqual(leaked, []);
    } finally {
      await session.close();
    }
  });

  test("旧 PDF 只在打开预览时补抽", async () => {
    const created = await createPage("旧页");
    const session = await openPage(false);
    try {
      await openEditor(session.page, created.id);
      await sendFiles(session.page, [{ name: "旧页.pdf", bytes: textPdf(1) }]);
      const fileId = await untilFile(created.id, "旧页.pdf");
      await until(async () => (await textState(fileId)).body?.state === "done", "第一次抽完");
      await session.close();
      await server.pause();
      d1(`DELETE FROM file_text WHERE user_id = 'usr_default' AND file_id = '${fileId}'`);
      await server.resume();
      const cleared = await textState(fileId);
      assert.equal(cleared.status, 200, cleared.text);
      assert.equal(cleared.body.state, "none");
      const again = await openPage(false);
      try {
        await openEditor(again.page, created.id);
        await until(async () => (await textState(fileId)).body?.state === "done", "打开预览后补抽");
        const found = await api(`/api/search?q=${encodeURIComponent(TEXT_WORD)}`);
        assert.equal(found.status, 200, found.text);
        assert.equal(found.body.results.filter((item) => item.kind === "file" && item.id === fileId).length, 1);
        assert.deepEqual(again.leaked, []);
      } finally {
        await again.close();
      }
    } finally {
      await session.close();
    }
  });

  test("二十页在五秒内抽完并提交，编辑器里打的字还在", async (t) => {
    const created = await createPage("二十页");
    const session = await openPage(false);
    const { page } = session;
    try {
      await openEditor(page, created.id);
      const started = performance.now();
      await sendFiles(page, [{ name: "二十页.pdf", bytes: textPdf(20) }]);
      await page.locator(".bn-editor").click();
      await page.keyboard.press("Control+End");
      await page.keyboard.type("甲乙丙丁");
      const deadline = started + 5000;
      let fileId = "";
      await until(async () => {
        if (!(await page.locator(".bn-editor").innerText()).includes("甲乙丙丁")) {
          return false;
        }
        if (!fileId) {
          const listed = await api("/api/files?pageSize=50");
          const files = listed.body?.files;
          const found = Array.isArray(files) ? files.find((item) => item?.name === "二十页.pdf" && typeof item.id === "string") : null;
          if (!found) {
            return false;
          }
          fileId = found.id;
        }
        const state = await textState(fileId);
        return state.status === 200 && state.body?.state === "done";
      }, "二十页抽完且字还在", Math.max(1, deadline - performance.now()));
      const elapsed = performance.now() - started;
      t.diagnostic(`20-page drop through post ${elapsed}ms`);
      assert.equal(elapsed < 5000, true);
      const found = await api(`/api/search?q=${encodeURIComponent(TEXT_WORD)}`);
      const hit = found.body.results.find((item) => item.kind === "file" && item.id === fileId);
      assert.ok(hit);
      assert.equal(hit.title.includes(TEXT_WORD), true);
      assert.deepEqual(session.leaked, []);
    } finally {
      await session.close();
    }
  });

  test("Chromium 140 或缺失 getOrInsert 环境把带文字的 PDF 画进 canvas", async (t) => {
    const oldBrowser = CHROMIUM_140
      ? await chromium.launch({
          headless: true,
          executablePath: CHROMIUM_140,
          args: ["--no-sandbox", "--disable-dev-shm-usage"],
        })
      : await launchBrowser();
    const usePolyfillProbe = !CHROMIUM_140;
    try {
      if (usePolyfillProbe) {
        t.diagnostic("CHROMIUM_140_EXECUTABLE unset; exercising pdf-compat.js by deleting Map/WeakMap getOrInsert methods");
        const assetsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "apps", "web", "dist", "assets");
        const workerAsset = readdirSync(assetsDir).find((name) => name.includes("pdf.worker.min") && name.endsWith(".mjs"));
        assert.ok(workerAsset, `dist/assets 缺少 pdf.worker.min*.mjs：${assetsDir}`);
        const workerCode = readFileSync(path.join(assetsDir, workerAsset), "utf8");
        const compatCode = readFileSync(path.resolve(assetsDir, "../../src/pdf-compat.js"), "utf8");
        assert.equal(workerCode.startsWith("function installUpsert"), true, `${workerAsset} 顶部缺少 pdf-compat.js 兼容代码`);
        assert.equal(workerCode.startsWith(compatCode), true, `${workerAsset} 顶部注入内容与 apps/web/src/pdf-compat.js 不一致`);
        const header = workerCode.slice(0, compatCode.length);
        const sandbox = vm.runInNewContext(`(() => {
          delete Map.prototype.getOrInsert;
          delete Map.prototype.getOrInsertComputed;
          delete WeakMap.prototype.getOrInsert;
          delete WeakMap.prototype.getOrInsertComputed;
          ${header}
          const m = new Map();
          const wm = new WeakMap();
          const k = {};
          return {
            m1: m.getOrInsert("a", 1),
            m2: m.getOrInsert("a", 2),
            mc1: m.getOrInsertComputed("b", (key) => key + "!"),
            mc2: m.getOrInsertComputed("b", () => "wrong"),
            w1: wm.getOrInsert(k, 10),
            w2: wm.getOrInsert(k, 20),
            wc: wm.getOrInsertComputed({}, () => 30),
            methods: [
              typeof Map.prototype.getOrInsert,
              typeof Map.prototype.getOrInsertComputed,
              typeof WeakMap.prototype.getOrInsert,
              typeof WeakMap.prototype.getOrInsertComputed,
            ].join(","),
          };
        })()`);
        assert.equal(sandbox.methods, "function,function,function,function");
        assert.equal(sandbox.m1, 1);
        assert.equal(sandbox.m2, 1);
        assert.equal(sandbox.mc1, "b!");
        assert.equal(sandbox.mc2, "b!");
        assert.equal(sandbox.w1, 10);
        assert.equal(sandbox.w2, 10);
        assert.equal(sandbox.wc, 30);
      }
      const created = await createPage("旧浏览器页");
      const session = await openPage(false, oldBrowser);
      const { page, leaked } = session;
      if (usePolyfillProbe) {
        await page.addInitScript(() => {
          for (const proto of [Map.prototype, WeakMap.prototype]) {
            delete proto.getOrInsert;
            delete proto.getOrInsertComputed;
          }
        });
      }
      try {
        await openEditor(page, created.id);
        await sendFiles(page, [{ name: "旧浏览器.pdf", bytes: textPdf(1) }]);
        const alert = page.getByRole("alert").filter({ hasText: "没能显示 PDF" });
        await until(async () => (await alert.count()) === 1 || (await canvasHasInk(page)), "pdf 有结果");
        assert.equal(await alert.count(), 0);
        assert.equal(await canvasHasInk(page), true);
        assert.deepEqual(leaked, []);
      } finally {
        await session.close();
      }
    } finally {
      await oldBrowser.close();
    }
  });
});

async function untilFile(pageId, name) {
  let found = "";
  await until(async () => {
    const blocks = await getBlocks(pageId);
    const block = blocks.find((item) => item.type === "pdfBlock" && item.props?.name === name);
    if (!block) {
      return false;
    }
    assert.match(block.props.fileId, /^[A-Za-z0-9_-]{1,80}$/);
    found = block.props.fileId;
    return true;
  }, name);
  return found;
}

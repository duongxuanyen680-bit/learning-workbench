import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { register } from "node:module";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launchDesktopSession } from "../scripts/desktop-session.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";
import { launchBrowser } from "../scripts/browser.mjs";
import { textPdf } from "../scripts/pdf-text-fixture.mjs";
import { realTmpdir } from "../scripts/test-helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
register(pathToFileURL(path.join(root, "scripts", "load-ts.mjs")));
const { readDataDir, validateDataDir, writeDataDir } = await import(
  pathToFileURL(path.join(root, "apps", "desktop", "src", "data-dir.ts")).href
);

const NOTE_TITLE = "目录甲的笔记";
const DB_HOST_TITLE = "目录甲的公式库";
const PDF_NAME = "目录甲资料.pdf";

async function until(check, message, ms = 15000) {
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
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(last ? `${message}: ${last}` : message);
}

/** 窗口内以同源 fetch 调 /api，返回状态码与 JSON。 */
function api(page, pathname, init = {}) {
  return page.evaluate(
    async ({ pathname, init }) => {
      const response = await fetch(pathname, init);
      const text = await response.text();
      let body = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }
      return { status: response.status, body, text };
    },
    { pathname, init },
  );
}

function jsonInit(method, body) {
  return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

async function waitForShell(page) {
  await page.locator("nav.side").waitFor({ timeout: 15000 });
}

async function openSettings(page) {
  await page.evaluate(() => {
    window.location.hash = "#/settings";
  });
  await page.getByRole("heading", { level: 1, name: "设置", exact: true }).waitFor({ timeout: 15000 });
}

async function shownDataDir(page) {
  await openSettings(page);
  const value = page.locator("[data-desktop-data-dir] .data-dir-path");
  await value.waitFor({ timeout: 15000 });
  return (await value.textContent())?.trim() ?? "";
}

async function stubDialog(app, result) {
  await app.evaluate(({ dialog }, stub) => {
    dialog.showOpenDialog = async () => stub;
  }, result);
}

async function clickChangeAndWaitReload(page, buttonName) {
  const navigated = page.waitForEvent("framenavigated", {
    predicate: (frame) => frame === page.mainFrame(),
    timeout: 15000,
  });
  await page.getByRole("button", { name: buttonName, exact: true }).click();
  await navigated;
  await page.waitForLoadState("domcontentloaded");
  await waitForShell(page);
}

async function listPages(page) {
  const result = await api(page, "/api/pages");
  assert.equal(result.status, 200, result.text);
  return result.body.pages ?? result.body.items ?? result.body;
}

async function listFiles(page) {
  const result = await api(page, "/api/files");
  assert.equal(result.status, 200, result.text);
  return result.body.files;
}

test("data-dir 边界：配置缺失或损坏回落默认目录，写入原子且只含 dataDir", async () => {
  const userData = await mkdtemp(path.join(realTmpdir(), "workbench-datadir-unit-"));
  const other = await mkdtemp(path.join(realTmpdir(), "workbench-datadir-other-"));
  try {
    assert.deepEqual(await readDataDir(userData), { dataDir: userData, configured: false });

    await writeDataDir(userData, other);
    const stored = JSON.parse(await readFile(path.join(userData, "desktop-settings.json"), "utf8"));
    assert.deepEqual(stored, { dataDir: other });
    assert.deepEqual(await readDataDir(userData), { dataDir: other, configured: true });

    await writeFile(path.join(userData, "desktop-settings.json"), "{ not json");
    assert.deepEqual(await readDataDir(userData), { dataDir: userData, configured: false });

    await writeFile(path.join(userData, "desktop-settings.json"), JSON.stringify({ dataDir: "relative/dir" }));
    assert.deepEqual(await readDataDir(userData), { dataDir: userData, configured: false });

    await writeFile(
      path.join(userData, "desktop-settings.json"),
      JSON.stringify({ dataDir: path.join(userData, "missing") }),
    );
    assert.deepEqual(await readDataDir(userData), { dataDir: userData, configured: false });

    const filePath = path.join(userData, "plain.txt");
    await writeFile(filePath, "x");
    assert.equal(await validateDataDir(filePath), null);
    assert.equal(await validateDataDir(""), null);
    assert.equal(await validateDataDir("   "), null);
    assert.equal(await validateDataDir(undefined), null);
    assert.equal(await validateDataDir(other), other);
  } finally {
    await rm(userData, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  }
});

test("桌面数据目录：首次选择、切换到 B 重启为空、切回 A 重启后笔记/公式库/PDF 完整", async (t) => {
  const dirA = await mkdtemp(path.join(realTmpdir(), "workbench-dir-a-"));
  const dirB = await mkdtemp(path.join(realTmpdir(), "workbench-dir-b-"));
  const sessions = [];
  const launch = async () => {
    const session = await launchDesktopSession({ userDataDir: dirA });
    sessions.push(session);
    await waitForShell(session.page);
    return session;
  };
  try {
    // 首次启动：没有 desktop-settings.json，默认目录为 --user-data-dir，并给出两个动作
    let session = await launch();
    const firstDialog = session.page.getByRole("dialog", { name: "选择数据目录" });
    await firstDialog.waitFor({ timeout: 15000 });
    assert.equal(await firstDialog.getByRole("button", { name: "使用默认目录", exact: true }).isVisible(), true);
    assert.equal(await firstDialog.getByRole("button", { name: "选择其他目录", exact: true }).isVisible(), true);
    assert.equal(await shownDataDir(session.page), dirA);
    await firstDialog.getByRole("button", { name: "使用默认目录", exact: true }).click();
    await firstDialog.waitFor({ state: "detached", timeout: 15000 });
    assert.deepEqual(JSON.parse(readFileSync(path.join(dirA, "desktop-settings.json"), "utf8")), { dataDir: dirA });

    // 目录 A：新建笔记、带公式的数据库、上传 PDF
    const { page } = session;
    const note = await api(page, "/api/pages", jsonInit("POST", { title: NOTE_TITLE, icon: null, parentId: null }));
    assert.equal(note.status, 201, note.text);
    const host = await api(page, "/api/pages", jsonInit("POST", { title: DB_HOST_TITLE, icon: null, parentId: null }));
    assert.equal(host.status, 201, host.text);
    const database = await api(page, "/api/databases", jsonInit("POST", { pageId: host.body.id, placement: "page" }));
    assert.equal(database.status, 201, database.text);
    const number = await api(page, `/api/databases/${database.body.id}/properties`, jsonInit("POST", { name: "数字", type: "number" }));
    assert.equal(number.status, 201, number.text);
    const formula = await api(
      page,
      `/api/databases/${database.body.id}/properties`,
      jsonInit("POST", { name: "两倍", type: "formula", formula: { source: 'prop("数字") * 2' } }),
    );
    assert.equal(formula.status, 201, formula.text);
    const row = await api(page, `/api/databases/${database.body.id}/rows`, jsonInit("POST", { title: "四" }));
    assert.equal(row.status, 201, row.text);
    const cell = await api(
      page,
      `/api/databases/${database.body.id}/rows/${row.body.id}/cells`,
      jsonInit("PUT", { propertyId: number.body.id, value: 4 }),
    );
    assert.equal(cell.status, 200, cell.text);

    const pdfBytes = [...textPdf(1)];
    const uploaded = await page.evaluate(
      async ({ name, bytes }) => {
        const data = Uint8Array.from(bytes);
        const created = await fetch("/api/files", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name, contentType: "application/pdf", byteCount: data.byteLength }),
        });
        if (created.status !== 201) {
          return { status: created.status, text: await created.text() };
        }
        const slot = await created.json();
        const put = await fetch(slot.uploadPath, {
          method: "PUT",
          headers: { "content-type": "application/pdf" },
          body: data,
        });
        return { status: put.status, id: slot.id, text: await put.text() };
      },
      { name: PDF_NAME, bytes: pdfBytes },
    );
    assert.equal(uploaded.status, 200, uploaded.text);

    async function assertDirAContent(page, label) {
      const pages = await listPages(page);
      const titles = pages.map((item) => item.title);
      assert.ok(titles.includes(NOTE_TITLE), `${label}: 缺少笔记，实际 ${JSON.stringify(titles)}`);
      assert.ok(titles.includes(DB_HOST_TITLE), `${label}: 缺少公式库宿主页`);
      const rows = await api(page, `/api/databases/${database.body.id}/rows`);
      assert.equal(rows.status, 200, rows.text);
      const saved = rows.body.rows.find((item) => item.id === row.body.id);
      assert.ok(saved, `${label}: 缺少数据库行`);
      assert.equal(saved.title, "四");
      assert.equal(saved.cells[number.body.id], 4);
      assert.equal(saved.cells[formula.body.id], 8, `${label}: 公式结果应为 8`);
      const files = await listFiles(page);
      const pdf = files.find((item) => item.id === uploaded.id);
      assert.ok(pdf, `${label}: 缺少 PDF 记录`);
      assert.equal(pdf.name, PDF_NAME);
      const content = await page.evaluate(async (id) => {
        const response = await fetch(`/api/files/${id}/content`);
        return { status: response.status, bytes: Array.from(new Uint8Array(await response.arrayBuffer())) };
      }, uploaded.id);
      assert.equal(content.status, 200);
      assert.deepEqual(content.bytes, pdfBytes, `${label}: PDF 内容不一致`);
    }

    await assertDirAContent(page, "目录 A 写入后");

    // 取消原生选择器：不切换
    await stubDialog(session.app, { canceled: true, filePaths: [] });
    await openSettings(page);
    await page.getByRole("button", { name: "更换目录", exact: true }).click();
    await page.waitForTimeout(500);
    assert.equal(await shownDataDir(page), dirA);

    // 切到目录 B：窗口重载，B 出现自己的 workbench.sqlite，A 的库仍在
    await stubDialog(session.app, { canceled: false, filePaths: [dirB] });
    await openSettings(page);
    await clickChangeAndWaitReload(page, "更换目录");
    assert.equal(await shownDataDir(page), dirB);
    assert.equal(existsSync(path.join(dirB, "workbench.sqlite")), true);
    assert.equal(existsSync(path.join(dirA, "workbench.sqlite")), true);
    assert.deepEqual(JSON.parse(readFileSync(path.join(dirA, "desktop-settings.json"), "utf8")), { dataDir: dirB });
    await session.close();

    // 重启：仍是 B，且 B 是干净的新目录
    session = await launch();
    assert.equal(await session.page.getByRole("dialog", { name: "选择数据目录" }).count(), 0);
    assert.equal(await shownDataDir(session.page), dirB);
    const bPages = await listPages(session.page);
    assert.deepEqual(bPages.map((item) => item.title).filter((title) => title === NOTE_TITLE || title === DB_HOST_TITLE), []);
    assert.deepEqual(await listFiles(session.page), []);
    const bDb = await api(session.page, `/api/databases/${database.body.id}`);
    assert.equal(bDb.status, 404, `目录 B 不应看到目录 A 的数据库: ${bDb.text}`);
    const bNote = await api(session.page, `/api/pages/${note.body.id}`);
    assert.equal(bNote.status, 404, `目录 B 不应看到目录 A 的笔记: ${bNote.text}`);
    t.diagnostic(`目录 B 重启后页面数 ${bPages.length}，文件数 0`);

    // 切回目录 A 并重启：A 的数据完整
    await stubDialog(session.app, { canceled: false, filePaths: [dirA] });
    await openSettings(session.page);
    await clickChangeAndWaitReload(session.page, "更换目录");
    assert.equal(await shownDataDir(session.page), dirA);
    await session.close();

    session = await launch();
    assert.equal(await shownDataDir(session.page), dirA);
    await assertDirAContent(session.page, "切回目录 A 重启后");
    await session.close();
  } finally {
    for (const item of sessions) {
      await item.close().catch(() => undefined);
    }
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

test("首次启动选择其他目录：直接以所选目录启动，重启后保持", async () => {
  const userData = await mkdtemp(path.join(realTmpdir(), "workbench-first-"));
  const chosen = await mkdtemp(path.join(realTmpdir(), "workbench-first-chosen-"));
  const sessions = [];
  try {
    let session = await launchDesktopSession({ userDataDir: userData });
    sessions.push(session);
    await waitForShell(session.page);
    const firstDialog = session.page.getByRole("dialog", { name: "选择数据目录" });
    await firstDialog.waitFor({ timeout: 15000 });
    await stubDialog(session.app, { canceled: false, filePaths: [chosen] });
    await clickChangeAndWaitReload(session.page, "选择其他目录");
    assert.equal(await session.page.getByRole("dialog", { name: "选择数据目录" }).count(), 0);
    assert.equal(await shownDataDir(session.page), chosen);
    assert.equal(existsSync(path.join(chosen, "workbench.sqlite")), true);
    assert.deepEqual(JSON.parse(readFileSync(path.join(userData, "desktop-settings.json"), "utf8")), { dataDir: chosen });
    await session.close();

    session = await launchDesktopSession({ userDataDir: userData });
    sessions.push(session);
    await waitForShell(session.page);
    assert.equal(await shownDataDir(session.page), chosen);
    await session.close();
  } finally {
    for (const item of sessions) {
      await item.close().catch(() => undefined);
    }
    await rm(userData, { recursive: true, force: true });
    await rm(chosen, { recursive: true, force: true });
  }
});

test("浏览器模式（HTTP 本地壳）设置页不渲染数据目录控件", async () => {
  const server = await startLocalWorker();
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.goto(`${server.origin}/#/settings`);
    await page.getByRole("heading", { level: 1, name: "设置", exact: true }).waitFor({ timeout: 15000 });
    assert.equal(await page.evaluate(() => typeof window.workbenchDesktop), "undefined");
    assert.equal(await page.locator("[data-desktop-data-dir]").count(), 0);
    assert.equal(await page.getByRole("button", { name: "更换目录", exact: true }).count(), 0);
    assert.equal(await page.getByRole("dialog", { name: "选择数据目录" }).count(), 0);
    assert.equal(await page.getByText("数据目录", { exact: true }).count(), 0);
  } finally {
    await browser.close();
    await server.stop();
  }
});

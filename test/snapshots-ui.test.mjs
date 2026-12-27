import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { after, before, test } from "node:test";
import { launchBrowser } from "../scripts/browser.mjs";
import { resolvePythonBin } from "../scripts/desktop-session.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";
import { createTestArtifactsDir, shouldKeepTestArtifacts } from "../scripts/test-helpers.mjs";

const shotDir = createTestArtifactsDir("snapshots-ui");
const moreShotDir = shotDir;
const TEN_MINUTES = 10 * 60 * 1000;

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

async function stays(check, ms, message) {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    if (!(await check())) {
      throw new Error(message);
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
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

function paragraph(id, sortKey, value, baseVersion = null) {
  return {
    id,
    parentBlockId: null,
    sortKey,
    type: "paragraph",
    props: {},
    content: [{ type: "text", text: value, styles: {} }],
    baseVersion,
  };
}

async function openPage(page, id) {
  await page.goto(`${server.origin}/#/library/${encodeURIComponent(id)}`);
  await page.locator("main .bn-editor").waitFor();
}

async function activate(locator) {
  await locator.focus();
  await locator.page().keyboard.press("Enter");
}

async function openHistory(page) {
  const title = page.locator("main").getByRole("textbox", { name: "页面标题", exact: true });
  await title.focus();
  await page.keyboard.press("Tab");
  const button = page.getByRole("button", { name: "历史", exact: true });
  assert.equal(await button.evaluate((element) => element === document.activeElement), true);
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "历史" });
  await dialog.waitFor();
  return dialog;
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

async function sqliteFiles(dir) {
  const found = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await sqliteFiles(full)));
    } else if (entry.name.endsWith(".sqlite")) {
      found.push(full);
    }
  }
  return found;
}

async function clearSnapshotTitle(snapshotId) {
  const files = await sqliteFiles(server.persistDir);
  const script = `
import sqlite3, sys
path, snapshot_id = sys.argv[1], sys.argv[2]
con = sqlite3.connect(path, timeout=5)
try:
    row = con.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='page_snapshots'").fetchone()
    if not row:
        print(0)
    else:
        cur = con.execute("UPDATE page_snapshots SET title = NULL, icon = NULL WHERE id = ?", (snapshot_id,))
        con.commit()
        print(cur.rowcount)
finally:
    con.close()
`;
  let updated = 0;
  for (const file of files) {
    const out = execFileSync(resolvePythonBin(), ["-c", script, file, snapshotId], { encoding: "utf8" }).trim();
    updated += Number(out);
  }
  assert.equal(updated, 1, files.join(","));
}

function installClock(page) {
  return page.addInitScript(() => {
    const origin = Date.now();
    let extra = 0;
    Date.now = () => origin + extra;
    window.__workbenchAdvance = (ms) => {
      extra += ms;
    };
  });
}

async function advance(page, ms) {
  await page.evaluate((step) => window.__workbenchAdvance(step), ms);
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

test("历史对话框能预览和恢复标题、图标、正文，没变化时不新增版本", async () => {
  const created = await createPage("旧标题历史");
  const patched = await api(`/api/pages/${created.id}`, {
    method: "PATCH",
    body: JSON.stringify({ icon: "star" }),
  });
  assert.equal(patched.status, 200, patched.text);
  await putBlocks(created.id, [paragraph("hist-body", "a0", "旧句子历史")]);
  const saved = await api(`/api/pages/${created.id}/snapshots`, {
    method: "POST",
    headers: { "x-workbench-test-now": String(Date.UTC(2026, 3, 2, 7, 5)) },
    body: JSON.stringify({ source: "manual" }),
  });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.body.saved, true);
  const renamed = await api(`/api/pages/${created.id}`, {
    method: "PATCH",
    body: JSON.stringify({ title: "新标题历史", icon: "note" }),
  });
  assert.equal(renamed.status, 200, renamed.text);
  const current = await getBlocks(created.id);
  await putBlocks(created.id, [paragraph(current[0].id, current[0].sortKey, "新句子历史", current[0].version)]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    const title = page.locator("main").getByRole("textbox", { name: "页面标题", exact: true });
    await until(() => title.inputValue().then((value) => value === "新标题历史"), "新标题");
    await page.getByText("新句子历史", { exact: true }).waitFor();
    const dialog = await openHistory(page);
    const row = dialog.getByRole("listitem").filter({ hasText: "2026-04-02 15:05" });
    await row.waitFor();
    assert.equal(await row.getByText("手动", { exact: true }).count(), 1);
    const numeric = await row.getByText("2026-04-02 15:05", { exact: true }).evaluate((element) => getComputedStyle(element).fontVariantNumeric);
    assert.equal(numeric.includes("tabular-nums"), true);
    await activate(row.getByRole("button", { name: "预览", exact: true }));
    await until(() => dialog.getByText("旧句子历史", { exact: true }).isVisible(), "预览旧句子");
    await until(() => dialog.getByText("旧标题历史", { exact: true }).isVisible(), "预览旧标题");
    assert.equal(await dialog.locator("svg[data-icon='star']").getAttribute("aria-hidden"), "true");
    assert.equal(await title.inputValue(), "新标题历史");
    assert.equal((await page.locator("main .bn-editor").innerText()).includes("新句子历史"), true);
    assert.equal(await page.locator(".primary").count(), 0);
    assert.equal(await dialog.locator(".primary").count(), 0);
    await page.screenshot({ path: `${shotDir}/snapshot-1280.png` });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.screenshot({ path: `${shotDir}/snapshot-dark.png` });
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 560, height: 800 });
    await sideSettled(page);
    await noHorizontalScroll(page);
    const save = dialog.getByRole("button", { name: "保存版本", exact: true });
    await save.scrollIntoViewIfNeeded();
    await save.focus();
    const box = await save.boundingBox();
    const view = page.viewportSize();
    assert.ok(box && view);
    assert.ok(box.x >= -1 && box.x + box.width <= view.width + 1);
    assert.ok(box.y >= -1 && box.y + box.height <= view.height + 1);
    await page.screenshot({ path: `${shotDir}/snapshot-560.png` });
    await page.setViewportSize({ width: 1280, height: 800 });
    await activate(row.getByRole("button", { name: "恢复这一版", exact: true }));
    const confirm = page.getByRole("dialog", { name: "恢复这一版" });
    await confirm.waitFor();
    const confirmText = await confirm.innerText();
    const titleAt = confirmText.indexOf("旧标题历史");
    const iconAt = confirmText.indexOf("星标");
    const explainAt = confirmText.indexOf("恢复会用这一版替换现在的标题、图标和正文");
    assert.ok(titleAt >= 0 && iconAt >= 0 && explainAt > titleAt && explainAt > iconAt);
    assert.equal(await confirm.locator("svg[data-icon='star']").count(), 1);
    for (const name of ["取消", "恢复"]) {
      const button = confirm.getByRole("button", { name, exact: true });
      const className = (await button.getAttribute("class")) ?? "";
      assert.equal(className.includes("primary"), false);
      assert.equal(className.includes("ghost"), true);
    }
    await page.screenshot({ path: `${shotDir}/snapshot-restore-confirm-1280.png` });
    await activate(confirm.getByRole("button", { name: "取消", exact: true }));
    await until(async () => (await page.getByRole("dialog", { name: "恢复这一版" }).count()) === 0, "确认框关闭");
    assert.equal(await title.inputValue(), "新标题历史");
    assert.equal((await page.locator("main .bn-editor").innerText()).includes("新句子历史"), true);
    await activate(row.getByRole("button", { name: "恢复这一版", exact: true }));
    await activate(page.getByRole("dialog", { name: "恢复这一版" }).getByRole("button", { name: "恢复", exact: true }));
    await until(() => title.inputValue().then((value) => value === "旧标题历史"), "标题恢复");
    await until(() => page.locator("main .title-row svg[data-icon='star']").isVisible(), "图标恢复");
    await until(async () => {
      const body = await page.locator("main .bn-editor").innerText();
      return body.includes("旧句子历史") && !body.includes("新句子历史");
    }, "正文恢复");
    await page.reload();
    await page.getByText("旧句子历史", { exact: true }).waitFor();
    assert.equal(await title.inputValue(), "旧标题历史");
    assert.equal(await page.locator("main .title-row svg[data-icon='star']").count(), 1);
    const again = await openHistory(page);
    await until(async () => (await again.getByRole("listitem").count()) >= 1, "历史名单");
    const before = await again.getByRole("listitem").count();
    await activate(again.getByRole("button", { name: "保存版本", exact: true }));
    await until(() => again.getByRole("status").filter({ hasText: "没有新的改动" }).isVisible(), "没有新的改动");
    assert.equal(await again.getByRole("listitem").count(), before);
  } finally {
    await page.close();
  }
});

test("没有标题的旧快照只恢复正文，确认框把这件事说清楚", async () => {
  const created = await createPage("保持这个标题");
  const icon = await api(`/api/pages/${created.id}`, {
    method: "PATCH",
    body: JSON.stringify({ icon: "note" }),
  });
  assert.equal(icon.status, 200, icon.text);
  await putBlocks(created.id, [paragraph("null-title", "a0", "快照正文")]);
  const saved = await api(`/api/pages/${created.id}/snapshots`, {
    method: "POST",
    body: JSON.stringify({ source: "manual" }),
  });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.body.saved, true);
  await clearSnapshotTitle(saved.body.id);
  const detail = await api(`/api/pages/${created.id}/snapshots/${saved.body.id}`);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.body.title, null);
  assert.equal(detail.body.icon, null);
  const current = await getBlocks(created.id);
  await putBlocks(created.id, [paragraph(current[0].id, current[0].sortKey, "现在正文", current[0].version)]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    const title = page.locator("main").getByRole("textbox", { name: "页面标题", exact: true });
    await until(() => title.inputValue().then((value) => value === "保持这个标题"), "当前标题");
    const dialog = await openHistory(page);
    await activate(dialog.getByRole("button", { name: "恢复这一版", exact: true }));
    const confirm = page.getByRole("dialog", { name: "恢复这一版" });
    const text = await confirm.innerText();
    assert.equal(text.includes("只会替换正文"), true);
    assert.equal(text.includes("恢复会用这一版替换现在的标题、图标和正文"), false);
    await activate(confirm.getByRole("button", { name: "恢复", exact: true }));
    await until(async () => (await page.locator("main .bn-editor").innerText()).includes("快照正文"), "正文回到快照");
    assert.equal(await title.inputValue(), "保持这个标题");
    assert.equal(await page.locator("main .title-row svg[data-icon='note']").count(), 1);
    assert.equal((await page.locator("main .bn-editor").innerText()).includes("现在正文"), false);
  } finally {
    await page.close();
  }
});

test("编辑器打开后把时间拨过十分钟，改过才多一份自动版本", async () => {
  const created = await createPage("自动页ui");
  await putBlocks(created.id, [paragraph("auto-body", "a0", "自动正文")]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await installClock(page);
    await openPage(page, created.id);
    await page.getByText("自动正文", { exact: true }).waitFor();
    const dialog = await openHistory(page);
    await dialog.getByText("还没有历史版本", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await until(async () => (await page.getByRole("dialog", { name: "历史" }).count()) === 0, "历史关闭");
    await advance(page, TEN_MINUTES + 50);
    const once = await openHistory(page);
    await until(() => once.getByText("自动", { exact: true }).isVisible(), "第一份自动");
    assert.equal(await once.getByText("自动", { exact: true }).count(), 1);
    await page.keyboard.press("Escape");
    await advance(page, TEN_MINUTES + 50);
    const same = await openHistory(page);
    await until(async () => (await same.getByText("自动", { exact: true }).count()) === 1, "仍是一份自动");
    await page.keyboard.press("Escape");
    await page.locator("main .bn-editor").click();
    await page.keyboard.press("End");
    await page.keyboard.type("又改");
    await until(async () => JSON.stringify(await getBlocks(created.id)).includes("又改"), "正文已改");
    await advance(page, TEN_MINUTES + 50);
    const twice = await openHistory(page);
    await until(async () => (await twice.getByText("自动", { exact: true }).count()) === 2, "第二份自动");
  } finally {
    await page.close();
  }
});

test("自动版本的请求在飞时跳过下一次，卸掉编辑器后不再发送", async () => {
  const created = await createPage("在飞页ui");
  await putBlocks(created.id, [paragraph("fly-body", "a0", "在飞正文")]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  let posts = 0;
  let finished = 0;
  let releaseHold = () => {};
  const hold = new Promise((resolve) => {
    releaseHold = resolve;
  });
  await page.route(/\/api\/pages\/[^/]+\/snapshots$/, async (route) => {
    const request = route.request();
    if (request.method() !== "POST") {
      await route.continue();
      return;
    }
    assert.equal((request.postData() ?? "").includes('"auto"'), true);
    posts += 1;
    if (posts === 1) {
      await hold;
    }
    await route.continue();
    finished += 1;
  });
  try {
    await installClock(page);
    await openPage(page, created.id);
    await page.getByText("在飞正文", { exact: true }).waitFor();
    await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
    }));
    assert.equal(posts, 0);
    await advance(page, TEN_MINUTES + 50);
    await until(() => posts === 1, "第一份请求已发出");
    await advance(page, TEN_MINUTES + 50);
    await stays(() => posts === 1, 1200, "在飞时又发出了一份");
    releaseHold();
    await until(() => finished === 1, "第一份请求结束");
    await stays(() => posts === 1 && finished === 1, 1200, "跳过的那次被补发了");
    await page.evaluate(() => {
      window.location.hash = "#/library";
    });
    await page.getByRole("heading", { level: 1, name: "资料", exact: true }).waitFor();
    await until(async () => (await page.locator(".bn-editor").count()) === 0, "编辑器已卸下");
    await advance(page, TEN_MINUTES + 50);
    await stays(() => posts === 1, 1200, "卸掉编辑器后又发出了请求");
  } finally {
    releaseHold();
    await page.unroute(/\/api\/pages\/[^/]+\/snapshots$/).catch(() => {});
    await page.close();
  }
});

test("标题失焦的改名晚于恢复时，恢复后的标题还在", async () => {
  const created = await createPage("快照标题");
  await putBlocks(created.id, [paragraph("race-body", "a0", "快照正文")]);
  const saved = await api(`/api/pages/${created.id}/snapshots`, {
    method: "POST",
    body: JSON.stringify({ source: "manual" }),
  });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.body.saved, true);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  let releasePatch = () => {};
  const patchGate = new Promise((resolve) => {
    releasePatch = resolve;
  });
  let patchBody = "";
  let patchArrived = false;
  let patchDone = false;
  let restoreArrived = false;
  let restoreDone = false;
  const pagePath = new RegExp(`/api/pages/${created.id}$`);
  const restorePath = new RegExp(`/api/pages/${created.id}/snapshots/[^/]+/restore$`);
  await page.route(restorePath, async (route) => {
    restoreArrived = true;
    await route.continue();
    restoreDone = true;
  });
  await page.route(pagePath, async (route) => {
    const request = route.request();
    if (request.method() !== "PATCH") {
      await route.continue();
      return;
    }
    patchBody = request.postData() ?? "";
    patchArrived = true;
    await patchGate;
    await route.continue();
    patchDone = true;
  });
  try {
    await openPage(page, created.id);
    const title = page.locator("main").getByRole("textbox", { name: "页面标题", exact: true });
    await until(() => title.inputValue().then((value) => value === "快照标题"), "原标题");
    await title.fill("手改标题");
    await title.press("Tab");
    await until(() => patchArrived, "改名请求已发出");
    assert.equal(patchBody.includes("手改标题"), true);
    const history = page.getByRole("button", { name: "历史", exact: true });
    assert.equal(await history.evaluate((element) => element === document.activeElement), true);
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "历史" });
    await dialog.waitFor();
    await activate(dialog.getByRole("button", { name: "恢复这一版", exact: true }));
    const confirm = page.getByRole("dialog", { name: "恢复这一版" });
    await confirm.waitFor();
    const restoreButton = confirm.getByRole("button", { name: "恢复", exact: true });
    await activate(restoreButton);
    await until(async () => restoreArrived || (await restoreButton.isDisabled()), "恢复已开始或在等改名");
    if (restoreArrived) {
      await until(() => restoreDone, "恢复先写完");
    }
    releasePatch();
    await until(() => patchDone, "改名写完");
    if (!restoreArrived) {
      await until(() => restoreArrived, "改名之后才恢复");
    }
    await until(() => restoreDone, "恢复写完");
    await until(async () => (await page.getByRole("dialog", { name: "恢复这一版" }).count()) === 0, "确认框关闭");
    const loaded = await api(`/api/pages/${created.id}`);
    assert.equal(loaded.status, 200, loaded.text);
    assert.equal(loaded.body.title, "快照标题");
    await until(() => title.inputValue().then((value) => value === "快照标题"), "界面标题是快照标题");
  } finally {
    releasePatch();
    await page.unroute(restorePath).catch(() => {});
    await page.unroute(pagePath).catch(() => {});
    await page.close();
  }
});

test("历史对话框点更早的版本能看到最老那天的日备份", async () => {
  const created = await createPage("日备份翻页");
  let version = null;
  const blockId = "older-day";
  async function snap(text, stamp) {
    const current = version === null ? null : version;
    const written = await putBlocks(created.id, [paragraph(blockId, "a0", text, current)]);
    const match = written.find((item) => item.id === blockId);
    assert.ok(match);
    version = match.version;
    const saved = await api(`/api/pages/${created.id}/snapshots`, {
      method: "POST",
      headers: { "x-workbench-test-now": String(stamp) },
      body: JSON.stringify({ source: "manual" }),
    });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.body.saved, true, text);
  }
  for (let day = 0; day < 25; day += 1) {
    await snap(`更早${day}`, Date.UTC(2026, 9, 1 + day, 4, 0, 0));
  }
  for (let index = 0; index < 30; index += 1) {
    await snap(`同日${index}`, Date.UTC(2026, 9, 26, 4, 0, index));
  }
  await mkdir(moreShotDir, { recursive: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    const dialog = await openHistory(page);
    const more = dialog.getByRole("button", { name: "更早的版本", exact: true });
    await more.waitFor({ timeout: 10000 });
    const moreClass = (await more.getAttribute("class")) ?? "";
    assert.equal(moreClass.includes("primary"), false);
    assert.equal(moreClass.includes("ghost"), true);
    assert.equal(await page.locator(".primary").count(), 0);
    assert.equal(await dialog.getByText("2026-10-01 12:00", { exact: true }).count(), 0);
    await more.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(moreShotDir, "history-more-1280.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.screenshot({ path: path.join(moreShotDir, "history-more-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 560, height: 800 });
    await sideSettled(page);
    await noHorizontalScroll(page);
    await more.scrollIntoViewIfNeeded();
    const box = await more.boundingBox();
    const view = page.viewportSize();
    assert.ok(box && view);
    assert.ok(box.x >= -1 && box.x + box.width <= view.width + 1);
    assert.ok(box.y >= -1 && box.y + box.height <= view.height + 1);
    await page.screenshot({ path: path.join(moreShotDir, "history-more-560.png") });
    const started = performance.now();
    await activate(more);
    await until(() => dialog.getByText("2026-10-01 12:00", { exact: true }).isVisible(), "最老的日备份", 2000);
    assert.ok(performance.now() - started < 2000);
    await noHorizontalScroll(page);
  } finally {
    await page.close();
  }
});

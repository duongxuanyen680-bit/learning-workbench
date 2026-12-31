import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import path from "node:path";
import { desktopProcessMarker, listProcesses } from "../../scripts/desktop-session.mjs";
import { recordsFor } from "./records.mjs";
import { until } from "./wait.mjs";

export const HTML_FIXTURES = path.resolve(import.meta.dirname, "../fixtures/html-stand");

function request(page, pathname, method, body) {
  return page.evaluate(async ({ pathname, method, body }) => {
    const started = performance.now();
    const response = await fetch(pathname, { method, body, headers: body === undefined ? {} : { "content-type": "application/json" } });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 不是 JSON 时看原文 */ }
    return { status: response.status, body: json, text, ms: performance.now() - started };
  }, { pathname, method, body });
}

/** 从窗口里请求接口。ms 是收完响应的用时。 */
export function call(page, pathname, method = "GET", payload) {
  return request(page, pathname, method, payload === undefined ? undefined : JSON.stringify(payload));
}

/** 从窗口里用接口建数据和读数据，函数同 recordMakers。 */
export function recordsIn(page) {
  return recordsFor(null, (_user, pathname, { method, body } = {}) => request(page, pathname, method, body));
}

export async function listFiles(page) {
  const result = await call(page, "/api/files");
  assert.equal(result.status, 200, result.text);
  return result.body.files;
}

export function waitForShell(page, ms = 15000) {
  return page.locator("nav.side").waitFor({ timeout: ms });
}

/** 第一次启动时等主界面出现，并在选择数据目录时用默认目录。 */
export async function acceptDefaultDataDir(page) {
  await waitForShell(page);
  const dialog = page.getByRole("dialog", { name: "选择数据目录" });
  await dialog.getByRole("button", { name: "使用默认目录", exact: true }).click();
  await dialog.waitFor({ state: "detached", timeout: 15000 });
}

export function gotoHash(page, hash) {
  return page.evaluate((value) => { window.location.hash = value; }, hash);
}

export async function openSettings(page) {
  await gotoHash(page, "#/settings");
  await page.getByRole("heading", { level: 1, name: "设置", exact: true }).waitFor({ timeout: 15000 });
}

/** 打开设置页并展开数据目录的操作。 */
export async function openDirectoryControls(page) {
  await openSettings(page);
  const details = page.locator("[data-dir-details]");
  if (!await details.evaluate((node) => node.open)) await details.locator("summary").click();
}

/** 设置页显示的数据目录。 */
export async function shownDataDir(page) {
  await openSettings(page);
  const value = page.locator("[data-desktop-data-dir] .data-dir-path");
  await value.waitFor({ timeout: 15000 });
  return (await value.textContent())?.trim() ?? "";
}

/** 点击更换数据目录的按钮，等窗口用新目录重新载入。 */
export async function clickChangeAndWaitReload(page, buttonName) {
  const navigated = page.waitForEvent("framenavigated", { predicate: (frame) => frame === page.mainFrame(), timeout: 15000 });
  await page.getByRole("button", { name: buttonName, exact: true }).click();
  await navigated;
  await page.waitForLoadState("domcontentloaded");
  await waitForShell(page);
}

/** 让接下来的系统选择框直接选中 filePath，null 表示用户取消。 */
export function stubOpenDialog(app, filePath) {
  return app.evaluate(({ dialog }, stub) => {
    dialog.showOpenDialog = async () => stub;
  }, filePath === null ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [filePath] });
}

/** 展台里正在显示某个登记项的子框架，没有时为 null。 */
export function findLocalHtmlFrame(page, entryId) {
  return page.frames().find((frame) => frame.url().startsWith(`local-html://${entryId}/`)) ?? null;
}

/** 在界面里新建笔记并写一段正文，返回页面 id。 */
export async function createNoteInUi(page, title, body) {
  const records = recordsIn(page);
  await page.locator('nav a[href="#/library"]').click();
  await page.getByRole("button", { name: "新建页面", exact: true }).click();
  const titleInput = page.getByLabel("页面标题");
  await titleInput.waitFor({ timeout: 15000 });
  await titleInput.fill(title);
  await titleInput.press("Enter").catch(() => undefined);
  await page.locator(".bn-editor").waitFor({ timeout: 15000 });
  await page.locator(".bn-editor").click();
  await page.keyboard.type(body);
  await until(async () => (await page.locator(".bn-editor").innerText()).includes(body), "正文写入编辑器");
  await titleInput.blur();
  let id;
  await until(async () => {
    id = (await records.listPages()).find((item) => item.title === title)?.id;
    return id !== undefined;
  }, "页面已保存: " + title);
  await until(async () => JSON.stringify(await records.getBlocks(id)).includes(body), "正文已保存: " + body);
  return id;
}

/** 页面、正文和主区域各自超出可视宽度的像素。 */
export function overflow(page) {
  return page.evaluate(() => {
    const beyond = (node) => (node ? node.scrollWidth - node.clientWidth : 0);
    return {
      doc: beyond(document.documentElement),
      body: beyond(document.body),
      main: beyond(document.querySelector("main")),
      width: window.innerWidth,
    };
  });
}

/** 打开技能页的一个科目。 */
export async function openSkillsTab(page, subject) {
  await gotoHash(page, "#/skills");
  await page.locator("[data-ky-tabs]").waitFor({ timeout: 15000 });
  await page.locator(`[data-ky-tabs] [data-ky-subject="${subject}"]`).click();
  await page.locator(`[data-ky-tabs] [data-ky-subject="${subject}"][aria-selected="true"]`).waitFor({ timeout: 15000 });
}

/** 打开技能页里一道题的抽屉。 */
export async function openRow(page, subject, id) {
  await openSkillsTab(page, subject);
  await page.locator(`[data-ky-row="${id}"] .ky-row-button`).click();
  const drawer = page.locator("[data-ky-drawer]");
  await drawer.waitFor({ timeout: 15000 });
  return drawer;
}

const checkout = path.resolve(import.meta.dirname, "../..");

/** 从现在起，由本次检出的代码启动的桌面和桥接进程。先前已有的和用户自己打开的不算。 */
export function trackProcesses() {
  const before = new Set(listProcesses("").map((item) => item.pid));
  const started = (pattern) => listProcesses(pattern).filter(({ pid, line }) =>
    !before.has(pid) && [checkout, desktopProcessMarker].some((dir) => line.toLowerCase().includes(dir.toLowerCase())));
  return {
    ownBridges: () => started("kaoyan-bridge.py"),
    ownElectron: () => started(desktopProcessMarker),
  };
}

/** 用例结束时关闭窗口、结束残留进程、删除临时目录。 */
export async function cleanUp({ sessions, processes, dir }) {
  for (const session of sessions) await session.close().catch(() => undefined);
  for (const { pid } of [...processes.ownBridges(), ...processes.ownElectron()]) {
    try { process.kill(pid, "SIGKILL"); } catch { /* 已经退出 */ }
  }
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/** 桌面当前给界面的考研模型。 */
export async function modelOf(page) {
  const result = await call(page, "/api/kaoyan/model");
  assert.equal(result.status, 200, result.text);
  return result.body;
}

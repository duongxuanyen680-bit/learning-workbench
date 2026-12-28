import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after } from "node:test";
import { desktopProcessMarker, launchDesktopSession, listProcesses } from "./desktop-session.mjs";
import { realTmpdir } from "./test-helpers.mjs";

/** 每个候选包用例文件一个临时根目录。结束时依次关闭窗口、执行 release、删除目录。 */
export async function candidateSandbox(name, release = async () => {}) {
  const base = await mkdtemp(path.join(realTmpdir(), `workbench-候选 ${name}-`));
  const sessions = [];
  after(async () => {
    for (const session of sessions) await session.close();
    await release();
    await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return {
    base,
    async dir(rel) {
      const dir = path.join(base, rel);
      await mkdir(dir, { recursive: true });
      return dir;
    },
    async launch(userDataDir, env) {
      const session = await launchDesktopSession({ userDataDir, env });
      sessions.push(session);
      return session;
    },
  };
}

export function pointTo(userData, dataDir) {
  return writeFile(path.join(userData, "desktop-settings.json"), JSON.stringify({ dataDir }));
}

export async function pointerOf(userData) {
  return JSON.parse(await readFile(path.join(userData, "desktop-settings.json"), "utf8")).dataDir;
}

export function call(page, pathname, method = "GET", body) {
  return page.evaluate(async ({ pathname, method, body }) => {
    const response = await fetch(pathname, {
      method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON 响应保留原文 */ }
    return { status: response.status, body: json, text };
  }, { pathname, method, body });
}

export async function createPage(page, title) {
  const result = await call(page, "/api/pages", "POST", { title });
  assert.equal(result.status, 201, result.text);
  return result.body;
}

export async function pageTitles(page) {
  const titles = [];
  let cursor = null;
  do {
    const result = await call(page, "/api/pages" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""));
    assert.equal(result.status, 200, result.text);
    titles.push(...result.body.pages.map((item) => item.title));
    cursor = result.body.nextCursor;
  } while (cursor);
  return titles;
}

export function shell(page) {
  return page.locator("nav.side").waitFor({ timeout: 15000 });
}

export async function recovery(page, reasons) {
  const screen = page.locator("[data-recovery-screen]");
  await screen.waitFor({ timeout: 15000 });
  const reason = await screen.getAttribute("data-recovery-reason");
  assert.ok(reasons.includes(reason), `恢复窗口原因为 ${reason}`);
}

/** 解除故障后点击重试，返回新的主窗口。 */
export async function retryOpen(session) {
  const next = session.app.waitForEvent("window", { timeout: 15000 });
  await session.page.getByRole("button", { name: "重试打开", exact: true }).click();
  const page = await next;
  await shell(page);
  return page;
}

export async function treeDigest(dir) {
  const result = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    result[path.relative(dir, file)] = createHash("sha256").update(await readFile(file)).digest("hex");
  }
  return result;
}

export async function assertReleased(dataDir) {
  const deadline = Date.now() + 5000;
  while (listProcesses(desktopProcessMarker).some((item) => /workbench\.exe|electron/i.test(item.line)) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.deepEqual(listProcesses(desktopProcessMarker).filter((item) => /workbench\.exe|electron/i.test(item.line)), [], "退出后仍有程序进程");
  assert.equal(existsSync(path.join(dataDir, ".workbench.lock")), false, "退出后仍有写锁");
}

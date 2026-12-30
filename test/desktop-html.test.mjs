import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { register } from "node:module";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launchBrowser } from "../scripts/browser.mjs";
import { launchDesktopSession, probeProductListeningPorts } from "../scripts/desktop-session.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";
import { realTmpdir } from "../scripts/test-helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixturesDir = path.join(root, "test", "fixtures", "html-stand");

register(pathToFileURL(path.join(root, "scripts", "load-ts.mjs")));

const {
  HtmlRegistryStore,
  readHtmlRegistry,
  writeHtmlRegistry,
} = await import(pathToFileURL(path.join(root, "apps", "desktop", "src", "html-registry.ts")).href);

const {
  HtmlBlockedTracker,
  handleLocalHtmlRequest,
  isAllowedSubframeNavigationUrl,
} = await import(pathToFileURL(path.join(root, "apps", "desktop", "src", "local-html-protocol.ts")).href);

const SECRET_MARKER = "OUTSIDE_SECRET_DO_NOT_LEAK";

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

async function waitForShell(page) {
  await page.locator("nav.side").waitFor({ timeout: 15000 });
}

async function dismissFirstLaunchIfPresent(page) {
  const dialog = page.getByRole("dialog", { name: "选择数据目录" });
  try {
    await dialog.waitFor({ timeout: 3000 });
    await dialog.getByRole("button", { name: "使用默认目录", exact: true }).click();
    await dialog.waitFor({ state: "detached", timeout: 15000 });
  } catch {
    // already configured
  }
}

async function stubOpenDialog(app, result) {
  await app.evaluate(({ dialog }, stub) => {
    dialog.showOpenDialog = async () => stub;
  }, result);
}

function findLocalHtmlFrame(page, entryId) {
  return page.frames().find((frame) => frame.url().startsWith(`local-html://${entryId}/`)) ?? null;
}

async function tryFileSymlink(target, linkPath) {
  try {
    await symlink(target, linkPath);
    return true;
  } catch (error) {
    if (process.platform === "win32" && (error?.code === "EPERM" || error?.code === "EACCES")) {
      return false;
    }
    throw error;
  }
}

test("html-registry 与 local-html 协议边界：损坏容错、越界 404、POST 405、A/B 隔离与子框导航限制", async () => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-html-unit-"));
  const dataDir = path.join(tmp, "data");
  const dirA = path.join(tmp, "stand-a");
  const dirB = path.join(tmp, "stand-b");
  const outsideDir = path.join(tmp, "outside");
  const secretPath = path.join(tmp, "outside-secret.txt");
  try {
    await mkdir(dataDir, { recursive: true });
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(secretPath, SECRET_MARKER, "utf8");
    await writeFile(path.join(outsideDir, "escape-allowed.css"), SECRET_MARKER, "utf8");
    await copyFile(path.join(fixturesDir, "dashboard.html"), path.join(dirA, "dashboard.html"));
    await copyFile(path.join(fixturesDir, "stamp.js"), path.join(dirA, "stamp.js"));
    await mkdir(path.join(dirA, "assets"), { recursive: true });
    await writeFile(path.join(dirA, "assets", "helper.js"), "HELPER_OK", "utf8");
    await writeFile(path.join(dirA, "sibling.pdf"), SECRET_MARKER, "utf8");
    await writeFile(path.join(dirA, "data.json"), "{\"secret\":\"SIBLING_SECRET\"}", "utf8");
    await writeFile(path.join(dirA, "caption.vtt"), "WEBVTT\n\n00:00.000 --> 00:01.000\nhello\n", "utf8");
    await writeFile(path.join(dirA, "clip.mp4"), "0123456789ABCDEF", "utf8");
    await tryFileSymlink(secretPath, path.join(dirA, "escape.txt"));
    await symlink(outsideDir, path.join(dirA, "escape-link-dir"), process.platform === "win32" ? "junction" : "dir");
    await copyFile(path.join(fixturesDir, "plan.html"), path.join(dirB, "plan.html"));

    // v1 清单兼容：单文件收紧为 file-only 且 legacyAuthPending=true
    await writeFile(
      path.join(dataDir, "html-registry.json"),
      JSON.stringify({
        version: 1,
        entries: [{
          id: "legacy-entry-1",
          kind: "file",
          path: path.join(dirA, "dashboard.html"),
          title: "旧条目",
          group: "旧组",
          favorite: true,
        }],
      }),
      "utf8",
    );
    const legacy = await readHtmlRegistry(dataDir);
    assert.equal(legacy.error, null);
    assert.equal(legacy.entries.length, 1);
    assert.equal(legacy.entries[0].authMode, "file-only");
    assert.equal(legacy.entries[0].legacyAuthPending, true);

    // 损坏清单容错
    await writeFile(path.join(dataDir, "html-registry.json"), "{ bad json", "utf8");
    const broken = await readHtmlRegistry(dataDir);
    assert.deepEqual(broken.entries, []);
    assert.equal(typeof broken.error, "string");
    assert.ok(broken.error.length > 0);

    // 写入与重载
    await writeHtmlRegistry(dataDir, []);
    const store = new HtmlRegistryStore();
    await store.load(dataDir);
    const entryA = await store.add({ path: path.join(dirA, "dashboard.html"), kind: "file", title: "驾驶舱", group: "考研", favorite: true });
    const entryB = await store.add({ path: path.join(dirB, "plan.html"), kind: "file" });
    assert.ok(entryA && entryB);
    assert.notEqual(entryA.id, entryB.id);
    assert.equal(entryA.authMode, "file-only");

    const tracker = new HtmlBlockedTracker();
    const lookup = (id) => store.get(id);
    const onBlocked = (id, event) => tracker.record(id, event);

    // 未登记 host -> 404
    const unknownRes = await handleLocalHtmlRequest(new Request("local-html://nonexistent/index.html"), lookup, onBlocked);
    assert.equal(unknownRes.status, 404);

    // POST -> 405
    const postRes = await handleLocalHtmlRequest(
      new Request(`local-html://${entryA.id}/dashboard.html`, { method: "POST" }),
      lookup,
      onBlocked,
    );
    assert.equal(postRes.status, 405);

    // 单文件默认：主文件 200，同目录 stamp.js/sibling.pdf/plan.html/outside-secret.html 全部 403 且零泄露
    const mainFileRes = await handleLocalHtmlRequest(new Request(`local-html://${entryA.id}/dashboard.html`), lookup, onBlocked);
    assert.equal(mainFileRes.status, 200);
    for (const deniedPath of ["/stamp.js", "/sibling.pdf", "/plan.html", "/../outside-secret.html", "/%2e%2e/outside-secret.html"]) {
      const res = await handleLocalHtmlRequest(new Request(`local-html://${entryA.id}${deniedPath}`), lookup, onBlocked);
      assert.equal(res.status, 403, `expected 403 for ${deniedPath}`);
      const text = await res.text();
      assert.equal(text.includes(SECRET_MARKER), false, `leaked secret on ${deniedPath}`);
    }
    for (const badPath of ["/%2e%2e%2foutside-secret.txt"]) {
      const res = await handleLocalHtmlRequest(new Request(`local-html://${entryA.id}${badPath}`), lookup, onBlocked);
      assert.equal(res.status, 404, `expected 404 for ${badPath}`);
      assert.equal((await res.text()).includes(SECRET_MARKER), false);
    }
    for (const normalizedTxtPath of ["/../outside-secret.txt", "/%2e%2e/outside-secret.txt", "/escape.txt", "/definitely-missing.txt", "/data.json"]) {
      const res = await handleLocalHtmlRequest(new Request(`local-html://${entryA.id}${normalizedTxtPath}`), lookup, onBlocked);
      assert.equal(res.status, 403, `expected 403 for ${normalizedTxtPath}`);
      assert.equal((await res.text()).includes(SECRET_MARKER), false);
    }
    const blockedBefore = tracker.getSummary(entryA.id);
    assert.ok(blockedBefore.counts["unauthorized-sibling"] >= 4);
    assert.ok(blockedBefore.counts["disallowed-extension"] >= 1);

    // 显式授权伴随文件与资源目录：授权的 200，无关兄弟文件仍 403
    const authRes = await store.updateAuthorization(entryA.id, {
      mode: "companion-assets",
      allowedFiles: [path.join(dirA, "stamp.js"), path.join(dirA, "data.json"), path.join(dirA, "caption.vtt"), path.join(dirA, "clip.mp4")],
      assetsDir: path.join(dirA, "assets"),
    });
    assert.equal(authRes.ok, true);
    assert.equal((await handleLocalHtmlRequest(new Request(`local-html://${entryA.id}/stamp.js`), lookup)).status, 200);
    assert.equal((await handleLocalHtmlRequest(new Request(`local-html://${entryA.id}/assets/helper.js`), lookup)).status, 200);
    const jsonRes = await handleLocalHtmlRequest(new Request(`local-html://${entryA.id}/data.json`), lookup);
    assert.equal(jsonRes.status, 200);
    assert.match(jsonRes.headers.get("content-type") ?? "", /application\/json/);
    const vttRes = await handleLocalHtmlRequest(new Request(`local-html://${entryA.id}/caption.vtt`), lookup);
    assert.equal(vttRes.status, 200);
    assert.match(vttRes.headers.get("content-type") ?? "", /text\/vtt/);
    assert.equal((await handleLocalHtmlRequest(new Request(`local-html://${entryA.id}/sibling.pdf`), lookup)).status, 403);

    // Range 读取：206 与非法 416
    const rangeOk = await handleLocalHtmlRequest(
      new Request(`local-html://${entryA.id}/clip.mp4`, { headers: { range: "bytes=2-6" } }),
      lookup,
    );
    assert.equal(rangeOk.status, 206);
    assert.equal(rangeOk.headers.get("content-range"), "bytes 2-6/16");
    assert.equal(await rangeOk.text(), "23456");
    const rangeBad = await handleLocalHtmlRequest(
      new Request(`local-html://${entryA.id}/clip.mp4`, { headers: { range: "bytes=99-120" } }),
      lookup,
    );
    assert.equal(rangeBad.status, 416);

    // 目录登记防 junction 越界
    const dirEntry = await store.add({ path: dirA, kind: "directory" });
    assert.ok(dirEntry);
    const junctionEscape = await handleLocalHtmlRequest(
      new Request(`local-html://${dirEntry.id}/escape-link-dir/escape-allowed.css`),
      lookup,
    );
    assert.equal(junctionEscape.status, 404, "directory symlink/junction escape must return 404");
    assert.equal((await junctionEscape.text()).includes(SECRET_MARKER), false);

    // 重定位：必须确认可信，保留 id/title/group/favorite，并清空旧文件夹伴随授权
    const relocateDenied = await store.relocate(entryA.id, { path: path.join(dirB, "plan.html"), trustConfirmed: false });
    assert.equal(relocateDenied.ok, false);
    assert.equal(relocateDenied.code, "CONFIRM_REQUIRED");
    const relocated = await store.relocate(entryA.id, { path: path.join(dirB, "plan.html"), trustConfirmed: true });
    assert.equal(relocated.ok, true);
    assert.equal(relocated.entry.id, entryA.id);
    assert.equal(relocated.entry.title, "驾驶舱");
    assert.equal(relocated.entry.group, "考研");
    assert.equal(relocated.entry.favorite, true);
    assert.equal(relocated.entry.authMode, "file-only");
    assert.deepEqual(relocated.entry.allowedFiles, []);
    assert.equal(relocated.entry.assetsDir, null);

    // 子框导航规则
    const hasEntry = (id) => store.has(id);
    assert.equal(isAllowedSubframeNavigationUrl("about:blank", hasEntry), true);
    assert.equal(isAllowedSubframeNavigationUrl(`local-html://${entryA.id}/dashboard.html`, hasEntry), true);
    assert.equal(isAllowedSubframeNavigationUrl("local-html://unknown/x.html", hasEntry), false);
    assert.equal(isAllowedSubframeNavigationUrl("workbench://app/", hasEntry), false);
    assert.equal(isAllowedSubframeNavigationUrl("https://evil.example/", hasEntry), false);
    assert.equal(
      isAllowedSubframeNavigationUrl(
        `local-html://${entryA.id}/stamp.js`,
        hasEntry,
        `local-html://${entryA.id}/dashboard.html`,
      ),
      true,
    );
    assert.equal(
      isAllowedSubframeNavigationUrl(
        `local-html://${entryB.id}/plan.html`,
        hasEntry,
        `local-html://${entryA.id}/dashboard.html`,
      ),
      false,
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("桌面端舱 3 展台：登记、相对脚本/CSS、跨源隔离、分组收藏搜索刷新全屏、定位与重启持久化", async () => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-html-e2e-"));
  const userDataDir = path.join(tmp, "user-data");
  const cockpitDir = path.join(tmp, "cockpit");
  const planDir = path.join(tmp, "plan");
  const conclusionsDir = path.join(tmp, "conclusions");
  const secretPath = path.join(tmp, "outside-secret.txt");

  let session = null;
  let restarted = null;
  try {
    await mkdir(userDataDir, { recursive: true });
    await mkdir(cockpitDir, { recursive: true });
    await mkdir(planDir, { recursive: true });
    await mkdir(path.join(conclusionsDir, "notes"), { recursive: true });

    await writeFile(secretPath, SECRET_MARKER, "utf8");
    const cockpitFile = path.join(cockpitDir, "考研驾驶舱.html");
    await copyFile(path.join(fixturesDir, "dashboard.html"), cockpitFile);
    await copyFile(path.join(fixturesDir, "stamp.js"), path.join(cockpitDir, "stamp.js"));
    await tryFileSymlink(secretPath, path.join(cockpitDir, "escape.txt"));

    const planFile = path.join(planDir, "plan.html");
    await copyFile(path.join(fixturesDir, "plan.html"), planFile);

    await copyFile(
      path.join(fixturesDir, "notes", "conclusion.html"),
      path.join(conclusionsDir, "notes", "conclusion.html"),
    );
    await copyFile(
      path.join(fixturesDir, "notes", "conclusion.css"),
      path.join(conclusionsDir, "notes", "conclusion.css"),
    );

    session = await launchDesktopSession({ userDataDir });
    const { app, page } = session;
    await waitForShell(page);
    await dismissFirstLaunchIfPresent(page);

    // 侧栏进入展台
    const standLink = page.locator('nav a[href="#/html"]');
    await standLink.waitFor({ timeout: 15000 });
    assert.equal((await standLink.textContent())?.trim(), "展台");
    await standLink.click();
    await page.getByRole("heading", { level: 1, name: "展台", exact: true }).waitFor({ timeout: 15000 });

    // 1. 登记单文件 考研驾驶舱.html（默认仅单文件，同目录 stamp.js 被拦截并提示）
    await stubOpenDialog(app, { canceled: false, filePaths: [cockpitFile] });
    await page.getByRole("button", { name: "登记文件", exact: true }).click();
    const cockpitItem = page.locator("[data-html-entry-list] li").filter({ hasText: "考研驾驶舱" });
    await cockpitItem.waitFor({ timeout: 15000 });
    const cockpitId = await cockpitItem.getAttribute("data-entry-id");
    assert.ok(cockpitId);
    assert.equal((await page.locator("[data-html-auth-badge]").textContent())?.trim(), "仅单文件");

    // 验证 iframe sandbox 默认不含 allow-forms，且未授权时拦下同目录 stamp.js 并出现提示条
    const iframeEl = page.locator("iframe.html-stand-frame");
    await iframeEl.waitFor({ timeout: 15000 });
    assert.equal(
      await iframeEl.getAttribute("sandbox"),
      "allow-scripts allow-same-origin allow-downloads",
    );
    const iframeSrc = await iframeEl.getAttribute("src");
    assert.ok(iframeSrc?.startsWith(`local-html://${cockpitId}/`), `unexpected src: ${iframeSrc}`);
    await page.locator("[data-html-blocked-banner]").waitFor({ timeout: 15000 });
    assert.match(await page.locator("[data-html-blocked-banner]").innerText(), /同目录未授权文件/);

    // 显式通过界面授权伴随文件 stamp.js
    await stubOpenDialog(app, { canceled: false, filePaths: [path.join(cockpitDir, "stamp.js")] });
    await page.getByRole("button", { name: "授权附加文件", exact: true }).click();
    await until(async () => (await page.locator("[data-html-auth-badge]").textContent())?.trim() === "已授权附加资源", "授权状态更新");

    await until(async () => {
      const frame = findLocalHtmlFrame(page, cockpitId);
      if (!frame) return false;
      return (await frame.locator("#stamp").textContent()) === "STAMP_JS_LOADED";
    }, "stamp.js did not run inside local-html iframe after explicit authorization");

    const cockpitFrame = findLocalHtmlFrame(page, cockpitId);
    assert.ok(cockpitFrame);
    const runIdBefore = await cockpitFrame.locator("#run-id").textContent();
    assert.ok(runIdBefore && runIdBefore.length > 0);

    // 刷新后重新执行脚本
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    await until(async () => {
      const frame = findLocalHtmlFrame(page, cockpitId);
      if (!frame) return false;
      const runIdAfter = await frame.locator("#run-id").textContent();
      return Boolean(runIdAfter && runIdAfter !== runIdBefore);
    }, "iframe refresh did not re-execute stamp.js");

    // 2. 跨源沙箱硬边界实测（从 local-html iframe 内部发起攻击）
    const pagesBefore = await page.evaluate(async () => {
      const r = await fetch("/api/pages");
      const j = await r.json();
      return (j.pages ?? j.items ?? j).length;
    });

    const activeCockpitFrame = findLocalHtmlFrame(page, cockpitId);
    assert.ok(activeCockpitFrame);
    const isolationReport = await activeCockpitFrame.evaluate(async (marker) => {
      const probeFetch = async (url, init) => {
        try {
          const res = await fetch(url, init);
          const body = await res.text();
          return { ok: res.ok, status: res.status, leaked: body.includes(marker) };
        } catch (err) {
          return { ok: false, status: "FETCH_THREW", error: String(err), leaked: false };
        }
      };

      return {
        hasDesktopBridge: typeof window.workbenchDesktop !== "undefined",
        popupResult: window.open("https://example.com"),
        apiModules: await probeFetch("workbench://app/api/modules"),
        apiPagesGet: await probeFetch("workbench://app/api/pages"),
        apiPagesPost: await probeFetch("workbench://app/api/pages", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "偷渡页", icon: null, parentId: null }),
        }),
        apiDesktop: await probeFetch("workbench://app/api/desktop/html-registry"),
        dotdot: await probeFetch("../outside-secret.txt"),
        dotdotAllowed: await probeFetch("../outside-secret.html"),
        encodedDotdot: await probeFetch("/%2e%2e/outside-secret.txt"),
        encodedSlashDotdot: await probeFetch("/%2e%2e%2foutside-secret.txt"),
        symlinkEscape: await probeFetch("./escape.txt"),
        postLocalHtml: await probeFetch("./stamp.js", { method: "POST" }),
      };
    }, SECRET_MARKER);

    assert.equal(isolationReport.hasDesktopBridge, false, "iframe must not see workbenchDesktop");
    assert.equal(isolationReport.popupResult, null, "iframe must not open popup");
    for (const key of ["apiModules", "apiPagesGet", "apiPagesPost", "apiDesktop"]) {
      const res = isolationReport[key];
      assert.equal(res.ok, false, `${key} must fail, got ${JSON.stringify(res)}`);
      assert.ok(res.status === 403 || res.status === "FETCH_THREW", `${key} unexpected status: ${res.status}`);
    }
    for (const key of ["dotdot", "encodedDotdot"]) {
      const res = isolationReport[key];
      assert.equal(res.status, 403, `${key} (URL-normalized .txt) must return 403, got ${JSON.stringify(res)}`);
      assert.equal(res.leaked, false, `${key} leaked secret marker`);
    }
    for (const key of ["dotdotAllowed", "encodedSlashDotdot"]) {
      const res = isolationReport[key];
      const expected = key === "dotdotAllowed" ? 403 : 404;
      assert.equal(res.status, expected, `${key} must return ${expected}, got ${JSON.stringify(res)}`);
      assert.equal(res.leaked, false, `${key} leaked secret marker`);
    }
    assert.equal(
      isolationReport.symlinkEscape.status,
      403,
      `symlinkEscape (.txt) must return 403, got ${JSON.stringify(isolationReport.symlinkEscape)}`,
    );
    assert.equal(isolationReport.symlinkEscape.leaked, false, "symlinkEscape leaked secret marker");
    assert.equal(isolationReport.postLocalHtml.status, 405, "POST to local-html must return 405");

    // 确认主框页面列表未增加
    const pagesAfter = await page.evaluate(async () => {
      const r = await fetch("/api/pages");
      const j = await r.json();
      const list = j.pages ?? j.items ?? j;
      return { count: list.length, titles: list.map((p) => p.title) };
    });
    assert.equal(pagesAfter.count, pagesBefore, "POST from iframe must not create any page");
    assert.equal(pagesAfter.titles.includes("偷渡页"), false);

    // 3. 再登记复习计划 HTML 和二级结论目录
    await stubOpenDialog(app, { canceled: false, filePaths: [planFile] });
    await page.getByRole("button", { name: "登记文件", exact: true }).click();
    const planItem = page.locator("[data-html-entry-list] li").filter({ hasText: "plan" });
    await planItem.waitFor({ timeout: 15000 });
    const planId = await planItem.getAttribute("data-entry-id");
    assert.ok(planId && planId !== cockpitId);

    await stubOpenDialog(app, { canceled: false, filePaths: [conclusionsDir] });
    await page.getByRole("button", { name: "登记目录", exact: true }).click();
    const dirItem = page.locator("[data-html-entry-list] li").filter({ hasText: "conclusions" });
    await dirItem.waitFor({ timeout: 15000 });
    const dirId = await dirItem.getAttribute("data-entry-id");
    assert.ok(dirId && dirId !== cockpitId && dirId !== planId);

    // 目录列出 notes/conclusion.html 且相对 CSS 生效
    const subfileBtn = page.locator(".html-stand-subfile", { hasText: "notes/conclusion.html" });
    await subfileBtn.waitFor({ timeout: 15000 });
    await subfileBtn.click();
    await until(async () => {
      const frame = findLocalHtmlFrame(page, dirId);
      if (!frame) return false;
      const text = await frame.locator("#conclusion").textContent();
      return text === "CONCLUSION_HTML_READY";
    }, "conclusion.html did not load");

    const dirFrame = findLocalHtmlFrame(page, dirId);
    assert.ok(dirFrame);
    const conclusionColor = await dirFrame.locator("#conclusion").evaluate(
      (el) => getComputedStyle(el).color,
    );
    assert.equal(conclusionColor, "rgb(29, 78, 137)", "relative conclusion.css must apply");

    // A/B 跨登记项隔离：在目录框里无法读取 cockpit 的 stamp.js
    const crossEntryAttempt = await dirFrame.evaluate(async (otherId) => {
      try {
        const res = await fetch(`local-html://${otherId}/stamp.js`);
        return { ok: res.ok, status: res.status };
      } catch (err) {
        return { ok: false, status: "FETCH_THREW", error: String(err) };
      }
    }, cockpitId);
    assert.equal(crossEntryAttempt.ok, false, `cross-entry fetch must fail: ${JSON.stringify(crossEntryAttempt)}`);

    // 4. 分组、收藏置顶、搜索过滤
    await planItem.locator(".html-stand-item").click();
    await page.getByLabel("分组名称").fill("冲刺");
    await page.getByRole("button", { name: "保存分组", exact: true }).click();
    await page.getByRole("button", { name: "收藏", exact: true }).click();

    await until(async () => {
      const firstId = await page.locator("[data-html-entry-list] > li").first().getAttribute("data-entry-id");
      return firstId === planId;
    }, "favorited entry should be pinned first");

    // 分组筛选
    await page.locator(".html-stand-groups button", { hasText: "冲刺" }).click();
    assert.equal(await page.locator("[data-html-entry-list] > li").count(), 1);
    await page.locator(".html-stand-groups button", { hasText: "全部" }).click();
    assert.equal(await page.locator("[data-html-entry-list] > li").count(), 3);

    // 搜索过滤
    await page.getByLabel("搜索展台").fill("驾驶舱");
    assert.equal(await page.locator("[data-html-entry-list] > li").count(), 1);
    await page.getByLabel("搜索展台").fill("");
    assert.equal(await page.locator("[data-html-entry-list] > li").count(), 3);

    // 5. 窗口内全屏与退出全屏
    const reader = page.locator(".html-stand-reader");
    const viewport = await page.evaluate(() => ({ width: document.documentElement.clientWidth, height: document.documentElement.clientHeight }));
    const boxBefore = await reader.boundingBox();
    assert.ok(boxBefore && boxBefore.width < viewport.width);
    await page.getByRole("button", { name: "全屏", exact: true }).click();
    assert.equal(await reader.getAttribute("data-fullscreen"), "true");
    const boxFull = await reader.boundingBox();
    assert.ok(
      boxFull && boxFull.x === 0 && boxFull.y === 0 && boxFull.width >= viewport.width - 2 && boxFull.height >= viewport.height - 2,
      `unexpected fullscreen box: ${JSON.stringify(boxFull)} vs viewport ${JSON.stringify(viewport)}`,
    );
    await page.getByRole("button", { name: "退出全屏", exact: true }).click();
    assert.equal(await reader.getAttribute("data-fullscreen"), "false");
    const boxAfter = await reader.boundingBox();
    assert.ok(boxAfter && boxAfter.width < viewport.width);

    // 6. 在文件管理器中定位（主进程拿到真实源路径）
    await app.evaluate(({ shell }) => {
      globalThis.__revealedPaths = [];
      shell.showItemInFolder = (targetPath) => {
        globalThis.__revealedPaths.push(targetPath);
      };
    });
    // 退出全屏后的几十毫秒里，浏览器可能还按全屏布局把指针事件分给内嵌页。等指针真正落在按钮上再点。
    const locate = page.getByRole("button", { name: "在文件管理器中定位", exact: true });
    await until(async () => {
      await locate.hover();
      return locate.evaluate((node) => node.matches(":hover"));
    }, "退出全屏后指针没有回到工具栏按钮上");
    await locate.click();
    await until(async () => {
      const list = await app.evaluate(() => globalThis.__revealedPaths);
      return list.length === 1;
    }, "showItemInFolder was not called");
    const revealedPaths = await app.evaluate(() => globalThis.__revealedPaths);
    assert.equal(revealedPaths[0], planFile);

    // 6b. 重定位（迁移后保留 ID、标题、分组、收藏）
    const movedPlanDir = path.join(tmp, "plan-moved");
    await mkdir(movedPlanDir, { recursive: true });
    const movedPlanFile = path.join(movedPlanDir, "plan-moved.html");
    // 重定位会沿用条目 ID。区分两份网页，避免旧 iframe 在请求完成前满足检查。
    const originalPlan = await readFile(planFile, "utf8");
    await writeFile(movedPlanFile, originalPlan.replace("PLAN_HTML_READY", "MOVED_PLAN_READY"), "utf8");
    assert.equal(await findLocalHtmlFrame(page, planId).locator("#plan-marker").textContent(), "PLAN_HTML_READY");
    await stubOpenDialog(app, { canceled: false, filePaths: [movedPlanFile] });
    await page.getByRole("button", { name: "重定位", exact: true }).click();
    await page.locator("[data-html-relocate-confirm]").waitFor({ timeout: 15000 });
    await page.getByRole("button", { name: "确认重定位", exact: true }).click();
    await until(async () => {
      const frame = findLocalHtmlFrame(page, planId);
      return frame !== null && (await frame.locator("#plan-marker").textContent()) === "MOVED_PLAN_READY";
    }, "重定位后仍应保留原 entryId 并加载新路径");

    // 7. html-registry.json 落盘与重启持久化（schema v2）
    const registryFile = path.join(userDataDir, "html-registry.json");
    assert.equal(existsSync(registryFile), true);
    const savedJson = JSON.parse(readFileSync(registryFile, "utf8"));
    assert.equal(savedJson.version, 2);
    assert.equal(savedJson.entries.length, 3);
    assert.equal(savedJson.entries.find((item) => item.id === planId)?.path, movedPlanFile);

    await session.close();
    session = null;

    restarted = await launchDesktopSession({ userDataDir });
    await waitForShell(restarted.page);
    await restarted.page.locator('nav a[href="#/html"]').click();
    await restarted.page.getByRole("heading", { level: 1, name: "展台", exact: true }).waitFor({ timeout: 15000 });
    await until(
      async () => (await restarted.page.locator("[data-html-entry-list] > li").count()) === 3,
      "persisted entries did not reload after restart",
    );
    const firstAfterRestart = await restarted.page
      .locator("[data-html-entry-list] > li")
      .first()
      .getAttribute("data-entry-id");
    assert.equal(firstAfterRestart, planId, "favorite ordering must persist across restart");
  } finally {
    if (session) await session.close();
    if (restarted) await restarted.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test("浏览器模式下侧栏不渲染展台，产品启动零业务端口监听", async () => {
  const server = await startLocalWorker();
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(`${server.origin}/#/`);
    await until(() => page.locator("nav a").count().then((c) => c >= 6), "nav");
    const labels = await page.locator("nav a").evaluateAll((els) => els.map((el) => el.textContent?.trim() ?? ""));
    assert.deepEqual(labels, ["首页", "今天", "趋势", "薄弱点", "资料", "设置"]);
    await page.goto(`${server.origin}/#/html`);
    await until(async () => (await page.locator("[data-html-stand]").count()) === 0, "no html stand in browser");
    await page.close();
  } finally {
    await browser.close();
    await server.stop();
  }

  const probe = await probeProductListeningPorts();
  assert.equal(probe.listeningLines.length, 0, `Unexpected listening sockets: ${probe.listeningLines.join("; ")}`);
});

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
  "base64",
);

const EXPECTED_CSP = [
  "default-src 'self' data: blob:",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:",
  "style-src 'self' 'unsafe-inline' data: blob:",
  "img-src 'self' data: blob:",
  "font-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "connect-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "frame-src 'self' about: blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

async function registerEntry(page, entryPath, kind) {
  const result = await page.evaluate(async ({ entryPath, kind }) => {
    const res = await fetch("/api/desktop/html-registry/entries", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: entryPath, kind }),
    });
    return { status: res.status, body: await res.json() };
  }, { entryPath, kind });
  assert.equal(result.status, 201, "register failed: " + JSON.stringify(result));
  return result.body.entry.id;
}

async function openEntry(page, entryId) {
  await page.goto("workbench://app/#/html");
  const item = page.locator('[data-html-entry-list] li[data-entry-id="' + entryId + '"] .html-stand-item');
  await item.waitFor({ timeout: 15000 });
  await item.click();
  await until(() => findLocalHtmlFrame(page, entryId) !== null, "local-html frame " + entryId + " did not open");
  return findLocalHtmlFrame(page, entryId);
}

function probeFromFrame(frame, base) {
  return frame.evaluate(async (base) => {
    const probe = async (rel) => {
      try {
        const res = await fetch(rel);
        const text = await res.text();
        return { status: res.status, csp: res.headers.get("content-security-policy"), leaked: text.includes("SIBLING_SECRET") };
      } catch (err) {
        return { status: "FETCH_THREW", error: String(err), leaked: false };
      }
    };
    const out = {};
    for (const rel of ["./page.html", "./ok.css", "./ok.js", "./ok.png", "./.env", "./secret.txt", "./data.json", "./tool.py", "./db.sqlite", "./README", "./missing-file.txt", "./escape-allowed.css", "./escape-dir/escape-allowed.css", "./../outside/escape-allowed.css"]) {
      out[rel] = await probe(rel);
    }
    return out;
  }, base);
}

test("B1.2 舱 3：local-html 离线 CSP、单文件/目录后缀白名单、展台与嵌套 about:blank 出站请求全部拦截", async (t) => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-html-b12-"));
  const userDataDir = path.join(tmp, "user-data");
  const singleDir = path.join(tmp, "single");
  const dirStand = path.join(tmp, "dir-stand");
  const outsideDir = path.join(tmp, "outside");
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url ?? "");
    res.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*" });
    res.end("EXTERNAL_HIT");
  });
  let session = null;
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const externalBase = "http://127.0.0.1:" + server.address().port;
    for (const dir of [userDataDir, singleDir, dirStand, outsideDir]) {
      await mkdir(dir, { recursive: true });
    }
    const pageHtml = [
      "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>离线页</title>",
      "<style>#inline-style { color: rgb(4, 5, 6); }</style>",
      "<link rel=\"stylesheet\" href=\"./ok.css\">",
      "</head><body>",
      "<p id=\"inline-style\">inline</p>",
      "<p id=\"inline-script\">waiting</p>",
      "<p id=\"rel-script\">waiting</p>",
      "<p id=\"data-img\">waiting</p>",
      "<img id=\"pic\" src=\"./ok.png\">",
      "<script>document.getElementById('inline-script').textContent = 'INLINE_SCRIPT_OK';",
      "const im = new Image(); im.onload = () => { document.getElementById('data-img').textContent = 'DATA_URI_OK'; };",
      "im.src = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';<\/script>",
      "<script src=\"./ok.js\"><\/script>",
      "</body></html>",
    ].join("\n");
    await writeFile(path.join(outsideDir, "escape-allowed.css"), "SIBLING_SECRET", "utf8");
    for (const dir of [singleDir, dirStand]) {
      await writeFile(path.join(dir, "page.html"), pageHtml, "utf8");
      await writeFile(path.join(dir, "ok.css"), "#rel-script { color: rgb(7, 8, 9); }", "utf8");
      await writeFile(path.join(dir, "ok.js"), "document.getElementById('rel-script').textContent = 'REL_JS_OK';", "utf8");
      await writeFile(path.join(dir, "ok.png"), PNG_1X1);
      await writeFile(path.join(dir, ".env"), "SIBLING_SECRET=1", "utf8");
      await writeFile(path.join(dir, "secret.txt"), "SIBLING_SECRET", "utf8");
      await writeFile(path.join(dir, "data.json"), "{\"k\":\"SIBLING_SECRET\"}", "utf8");
      await writeFile(path.join(dir, "tool.py"), "SIBLING_SECRET", "utf8");
      await writeFile(path.join(dir, "db.sqlite"), "SIBLING_SECRET", "utf8");
      await writeFile(path.join(dir, "README"), "SIBLING_SECRET", "utf8");
      await tryFileSymlink(path.join(outsideDir, "escape-allowed.css"), path.join(dir, "escape-allowed.css"));
      await symlink(outsideDir, path.join(dir, "escape-dir"), process.platform === "win32" ? "junction" : "dir");
    }

    session = await launchDesktopSession({ userDataDir });
    const { page } = session;
    await waitForShell(page);
    await dismissFirstLaunchIfPresent(page);

    const singleId = await registerEntry(page, path.join(singleDir, "page.html"), "file");
    const dirId = await registerEntry(page, dirStand, "directory");

    // B2：单文件默认拒绝同目录 ok.css/ok.js/ok.png 与兄弟 PDF
    await writeFile(path.join(singleDir, "sibling.pdf"), "SIBLING_SECRET", "utf8");
    const unauthSingleFrame = await openEntry(page, singleId);
    const unauthReport = await unauthSingleFrame.evaluate(async () => {
      const out = {};
      for (const rel of ["./ok.css", "./ok.js", "./ok.png", "./sibling.pdf"]) {
        const res = await fetch(rel);
        const text = await res.text();
        out[rel] = { status: res.status, leaked: text.includes("SIBLING_SECRET") };
      }
      return out;
    });
    for (const rel of ["./ok.css", "./ok.js", "./ok.png", "./sibling.pdf"]) {
      assert.equal(unauthReport[rel].status, 403, `single default ${rel} must be 403`);
      assert.equal(unauthReport[rel].leaked, false);
    }

    // 显式授权单文件所需的三个伴随资源；sibling.pdf 仍保持 403
    const grantSingle = await page.evaluate(async ({ id, files }) => {
      const res = await fetch("/api/desktop/html-registry/entries/" + encodeURIComponent(id) + "/authorization", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "companion-assets", allowedFiles: files }),
      });
      return { status: res.status, text: await res.text() };
    }, {
      id: singleId,
      files: [path.join(singleDir, "ok.css"), path.join(singleDir, "ok.js"), path.join(singleDir, "ok.png")],
    });
    assert.equal(grantSingle.status, 200, grantSingle.text);

    for (const [label, entryId] of [["single", singleId], ["directory", dirId]]) {
      const frame = await openEntry(page, entryId);
      assert.ok(frame);
      if (label === "single") {
        await page.getByRole("button", { name: "刷新", exact: true }).click();
      } else {
        // 目录登记根路径返回目录下的页面；直接导航到 page.html
        await frame.goto("local-html://" + entryId + "/page.html").catch(() => undefined);
      }
      await until(async () => {
        const f = findLocalHtmlFrame(page, entryId);
        return f !== null && (await f.locator("#rel-script").textContent()) === "REL_JS_OK";
      }, label + ": relative ok.js did not run");
      const active = findLocalHtmlFrame(page, entryId);
      assert.equal(await active.locator("#inline-script").textContent(), "INLINE_SCRIPT_OK", label + ": inline script blocked by CSP");
      await until(async () => (await active.locator("#data-img").textContent()) === "DATA_URI_OK", label + ": data: image blocked by CSP");
      assert.equal(await active.locator("#inline-style").evaluate((el) => getComputedStyle(el).color), "rgb(4, 5, 6)", label + ": inline style blocked");
      assert.equal(await active.locator("#rel-script").evaluate((el) => getComputedStyle(el).color), "rgb(7, 8, 9)", label + ": relative css blocked");
      await until(async () => active.locator("#pic").evaluate((img) => img.complete && img.naturalWidth === 1), label + ": relative png did not load");

      const report = await probeFromFrame(active);
      t.diagnostic(label + " 后缀探测: " + JSON.stringify(report));
      for (const rel of ["./page.html", "./ok.css", "./ok.js", "./ok.png"]) {
        assert.equal(report[rel].status, 200, label + " " + rel + " should be 200: " + JSON.stringify(report[rel]));
      }
      assert.equal(report["./page.html"].csp, EXPECTED_CSP, label + ": CSP header mismatch");
      for (const rel of ["./.env", "./secret.txt", "./data.json", "./tool.py", "./db.sqlite", "./README", "./missing-file.txt"]) {
        assert.equal(report[rel].status, 403, label + " " + rel + " should be 403: " + JSON.stringify(report[rel]));
        assert.equal(report[rel].leaked, false, label + " " + rel + " leaked sibling secret");
        assert.equal(report[rel].csp, EXPECTED_CSP, label + " " + rel + ": 403 response missing CSP");
      }
      const expectedOutside = label === "single" ? 403 : 404;
      assert.equal(report["./../outside/escape-allowed.css"].status, expectedOutside, label + ": traversal mismatch");
      assert.equal(report["./escape-allowed.css"].status, expectedOutside, label + ": symlink escape mismatch");
      assert.equal(report["./escape-allowed.css"].leaked, false, label + ": symlink escape leaked");
      assert.equal(report["./escape-dir/escape-allowed.css"].status, expectedOutside, label + ": directory symlink/junction escape mismatch");
      assert.equal(report["./escape-dir/escape-allowed.css"].leaked, false, label + ": directory symlink/junction escape leaked");
      if (label === "single") {
        const siblingPdf = await active.evaluate(async () => {
          const res = await fetch("./sibling.pdf");
          return { status: res.status, leaked: (await res.text()).includes("SIBLING_SECRET") };
        });
        assert.equal(siblingPdf.status, 403);
        assert.equal(siblingPdf.leaked, false);
      }
    }

    // 出站拦截：展台页面本身 + 嵌套 about:blank 子框
    const frame = await openEntry(page, singleId);
    const attack = async (target, label) => {
      const result = await target.evaluate(async (base) => {
        let fetchResult;
        try {
          const res = await fetch(base + "/fetch", { mode: "no-cors" });
          fetchResult = "resolved:" + res.type;
        } catch (err) {
          fetchResult = "threw";
        }
        const imgResult = await new Promise((resolve) => {
          const img = new Image();
          img.onload = () => resolve("load");
          img.onerror = () => resolve("error");
          img.src = base + "/img.png";
          setTimeout(() => resolve("timeout"), 3000);
        });
        let xhrResult;
        try {
          xhrResult = await new Promise((resolve) => {
            const xhr = new XMLHttpRequest();
            xhr.onload = () => resolve("load");
            xhr.onerror = () => resolve("error");
            xhr.open("GET", base + "/xhr");
            xhr.send();
            setTimeout(() => resolve("timeout"), 3000);
          });
        } catch {
          xhrResult = "threw";
        }
        let wsResult;
        try {
          wsResult = await new Promise((resolve) => {
            const ws = new WebSocket(base.replace(/^http:/, "ws:") + "/ws");
            ws.onopen = () => {
              ws.close();
              resolve("open");
            };
            ws.onerror = () => resolve("error");
            setTimeout(() => resolve("timeout"), 3000);
          });
        } catch {
          wsResult = "threw";
        }
        return { fetchResult, imgResult, xhrResult, wsResult };
      }, externalBase);
      t.diagnostic(label + " 出站结果: " + JSON.stringify(result));
      assert.notEqual(result.imgResult, "load", label + ": external img must not load");
      assert.notEqual(result.wsResult, "open", label + ": external ws must not connect");
      return result;
    };

    await attack(frame, "展台页面");
    const blockedBanner = page.locator("[data-html-blocked-banner]");
    await until(
      async () => /外网或 CDN 请求/.test(await blockedBanner.innerText().catch(() => "")),
      "CSP 拦截外网或 CDN 请求后横幅应展示原因与离线建议",
      10000,
    );
    const blockedText = await blockedBanner.innerText();
    t.diagnostic("attack 后拦截横幅: " + JSON.stringify(blockedText));
    assert.match(blockedText, /外网或 CDN 请求/);
    assert.match(blockedText, /离线加载/);

    await frame.evaluate(() => {
      const nested = document.createElement("iframe");
      nested.id = "nested-blank";
      document.body.appendChild(nested);
    });
    const nestedHandle = await frame.locator("#nested-blank").elementHandle();
    const nestedFrame = await nestedHandle.contentFrame();
    assert.ok(nestedFrame, "nested about:blank frame missing");
    assert.equal(nestedFrame.url(), "about:blank");
    await attack(nestedFrame, "嵌套 about:blank");

    // 两层嵌套 about:blank
    await nestedFrame.evaluate(() => {
      const inner = document.createElement("iframe");
      inner.id = "nested-blank-inner";
      document.body.appendChild(inner);
    });
    const innerHandle = await nestedFrame.locator("#nested-blank-inner").elementHandle();
    const innerFrame = await innerHandle.contentFrame();
    assert.ok(innerFrame, "inner about:blank frame missing");
    await attack(innerFrame, "两层嵌套 about:blank");

    // 主框仍可正常访问自身 API
    const modulesStatus = await page.evaluate(async () => (await fetch("/api/modules")).status);
    assert.equal(modulesStatus, 200, "main frame /api/modules must stay 200");

    await page.waitForTimeout(1500);
    t.diagnostic("外部 HTTP 服务器收到的请求: " + JSON.stringify(hits));
    assert.deepEqual(hits, [], "external HTTP server must receive 0 requests from local-html stand");

    // 主框 workbench://app 的外部 http 请求不被该拦截影响
    const mainExternal = await page.evaluate(async (base) => {
      try {
        const res = await fetch(base + "/main-frame");
        return res.status;
      } catch (err) {
        return "threw:" + String(err);
      }
    }, externalBase);
    t.diagnostic("主框外部请求: " + JSON.stringify(mainExternal) + " hits=" + JSON.stringify(hits));
    assert.equal(mainExternal, 200, "main frame external http request must not be blocked");
    assert.deepEqual(hits, ["/main-frame"]);
  } finally {
    if (session) await session.close();
    await new Promise((resolve) => server.close(resolve));
    await rm(tmp, { recursive: true, force: true });
  }
});

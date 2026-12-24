import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launchBrowser } from "../scripts/browser.mjs";
import { launchDesktopSession, probeProductListeningPorts } from "../scripts/desktop-session.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixturesDir = path.join(root, "test", "fixtures", "html-stand");

register(pathToFileURL(path.join(root, "scripts", "load-ts.mjs")));

const {
  HtmlRegistryStore,
  readHtmlRegistry,
  writeHtmlRegistry,
} = await import(pathToFileURL(path.join(root, "apps", "desktop", "src", "html-registry.ts")).href);

const {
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

test("html-registry 与 local-html 协议边界：损坏容错、越界 404、POST 405、A/B 隔离与子框导航限制", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "workbench-html-unit-"));
  const dataDir = path.join(tmp, "data");
  const dirA = path.join(tmp, "stand-a");
  const dirB = path.join(tmp, "stand-b");
  const secretPath = path.join(tmp, "outside-secret.txt");
  try {
    await mkdir(dataDir, { recursive: true });
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });
    await writeFile(secretPath, SECRET_MARKER, "utf8");
    await copyFile(path.join(fixturesDir, "dashboard.html"), path.join(dirA, "dashboard.html"));
    await copyFile(path.join(fixturesDir, "stamp.js"), path.join(dirA, "stamp.js"));
    await symlink(secretPath, path.join(dirA, "escape.txt"));
    await copyFile(path.join(fixturesDir, "plan.html"), path.join(dirB, "plan.html"));

    // 缺失与损坏清单容错
    assert.deepEqual(await readHtmlRegistry(dataDir), { entries: [], error: null });
    await writeFile(path.join(dataDir, "html-registry.json"), "{ bad json", "utf8");
    const broken = await readHtmlRegistry(dataDir);
    assert.deepEqual(broken.entries, []);
    assert.equal(typeof broken.error, "string");
    assert.ok(broken.error.length > 0);

    // 写入与重载
    await writeHtmlRegistry(dataDir, []);
    const store = new HtmlRegistryStore();
    await store.load(dataDir);
    const entryA = await store.add({ path: path.join(dirA, "dashboard.html"), kind: "file" });
    const entryB = await store.add({ path: path.join(dirB, "plan.html"), kind: "file" });
    assert.ok(entryA && entryB);
    assert.notEqual(entryA.id, entryB.id);

    const lookup = (id) => store.get(id);

    // 未登记 host -> 404
    const unknownRes = await handleLocalHtmlRequest(new Request("local-html://nonexistent/index.html"), lookup);
    assert.equal(unknownRes.status, 404);

    // POST -> 405
    const postRes = await handleLocalHtmlRequest(
      new Request(`local-html://${entryA.id}/dashboard.html`, { method: "POST" }),
      lookup,
    );
    assert.equal(postRes.status, 405);

    // 越界路径与符号链接逃逸 -> 404 且正文不含外部机密
    for (const badPath of [
      "/../outside-secret.txt",
      "/%2e%2e/outside-secret.txt",
      "/%2e%2e%2foutside-secret.txt",
      "/escape.txt",
      "/plan.html", // 属于 B，不在 A 目录
    ]) {
      const res = await handleLocalHtmlRequest(new Request(`local-html://${entryA.id}${badPath}`), lookup);
      assert.equal(res.status, 404, `expected 404 for ${badPath}`);
      const text = await res.text();
      assert.equal(text.includes(SECRET_MARKER), false, `leaked secret on ${badPath}`);
    }

    // 正常文件读取 -> 200
    const okRes = await handleLocalHtmlRequest(new Request(`local-html://${entryA.id}/stamp.js`), lookup);
    assert.equal(okRes.status, 200);
    assert.ok((await okRes.text()).includes("STAMP_JS_LOADED"));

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
  const tmp = await mkdtemp(path.join(os.tmpdir(), "workbench-html-e2e-"));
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
    await symlink(secretPath, path.join(cockpitDir, "escape.txt"));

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

    // 1. 登记单文件 考研驾驶舱.html
    await stubOpenDialog(app, { canceled: false, filePaths: [cockpitFile] });
    await page.getByRole("button", { name: "登记文件", exact: true }).click();
    const cockpitItem = page.locator("[data-html-entry-list] li").filter({ hasText: "考研驾驶舱" });
    await cockpitItem.waitFor({ timeout: 15000 });
    const cockpitId = await cockpitItem.getAttribute("data-entry-id");
    assert.ok(cockpitId);

    // 验证 iframe sandbox 与相对 stamp.js 执行
    const iframeEl = page.locator("iframe.html-stand-frame");
    await iframeEl.waitFor({ timeout: 15000 });
    assert.equal(
      await iframeEl.getAttribute("sandbox"),
      "allow-scripts allow-same-origin allow-downloads",
    );
    const iframeSrc = await iframeEl.getAttribute("src");
    assert.ok(iframeSrc?.startsWith(`local-html://${cockpitId}/`), `unexpected src: ${iframeSrc}`);

    await until(async () => {
      const frame = findLocalHtmlFrame(page, cockpitId);
      if (!frame) return false;
      return (await frame.locator("#stamp").textContent()) === "STAMP_JS_LOADED";
    }, "stamp.js did not run inside local-html iframe");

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
        encodedDotdot: await probeFetch("/%2e%2e/outside-secret.txt"),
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
    for (const key of ["dotdot", "encodedDotdot", "symlinkEscape"]) {
      const res = isolationReport[key];
      assert.equal(res.status, 404, `${key} must return 404, got ${JSON.stringify(res)}`);
      assert.equal(res.leaked, false, `${key} leaked secret marker`);
    }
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
    await page.getByRole("button", { name: "在文件管理器中定位", exact: true }).click();
    await until(async () => {
      const list = await app.evaluate(() => globalThis.__revealedPaths);
      return list.length === 1;
    }, "showItemInFolder was not called");
    const revealedPaths = await app.evaluate(() => globalThis.__revealedPaths);
    assert.equal(revealedPaths[0], planFile);

    // 7. html-registry.json 落盘与重启持久化
    const registryFile = path.join(userDataDir, "html-registry.json");
    assert.equal(existsSync(registryFile), true);
    const savedJson = JSON.parse(readFileSync(registryFile, "utf8"));
    assert.equal(savedJson.version, 1);
    assert.equal(savedJson.entries.length, 3);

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

import { openWritableVocabTab, verifyFixture } from "../scripts/kaoyan-test.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { register } from "node:module";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launchDesktopSession, resolveKaoyanRepo, resolvePythonBin } from "../scripts/desktop-session.mjs";
import { textPdf } from "../scripts/pdf-text-fixture.mjs";
import { realTmpdir } from "../scripts/test-helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KAOYAN_REPO = resolveKaoyanRepo();
const PYTHON_BIN = resolvePythonBin();
const REAL_PYTHON_EXE = execFileSync(PYTHON_BIN, ["-B", "-c", "import sys; print(sys.executable)"], {
  encoding: "utf8",
  env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" },
}).trim();
const BRIDGE_PY = path.join(root, "apps", "desktop", "src", "kaoyan-bridge.py");
const PY_ENV = { PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" };

register(pathToFileURL(path.join(root, "scripts", "load-ts.mjs")));

const { parseActionRequest } = await import(pathToFileURL(path.join(root, "apps", "desktop", "src", "kaoyan-actions.ts")).href);
const { invalidatePythonLaunchCache, isExecutableCandidate, resolvePythonLaunch } = await import(
  pathToFileURL(path.join(root, "apps", "desktop", "src", "kaoyan-process.ts")).href
);
const { KaoyanConfigStore } = await import(pathToFileURL(path.join(root, "apps", "desktop", "src", "kaoyan-config.ts")).href);
const { KaoyanBridge } = await import(pathToFileURL(path.join(root, "apps", "desktop", "src", "kaoyan-bridge.ts")).href);
const { KaoyanService, createKaoyanApiHandler } = await import(
  pathToFileURL(path.join(root, "apps", "desktop", "src", "kaoyan-api.ts")).href
);
const { migrateDataDir } = await import(pathToFileURL(path.join(root, "apps", "desktop", "src", "data-dir.ts")).href);
const { readWindowState, sanitizeWindowBounds, writeWindowState } = await import(
  pathToFileURL(path.join(root, "apps", "desktop", "src", "window-state.ts")).href
);
const { openLocalRuntime } = await import(pathToFileURL(path.join(root, "packages", "local-runtime", "src", "index.ts")).href);

async function until(check, message, ms = 15000) {
  const deadline = performance.now() + ms;
  let last = null;
  while (performance.now() < deadline) {
    try {
      if (await check()) return;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(last ? `${message}: ${last}` : message);
}

async function seedWorkspace(ws, enabled = ["math", "vocab", "reading", "writing", "politics", "major"]) {
  await mkdir(ws, { recursive: true });
  execFileSync(
    PYTHON_BIN,
    [
      "-B",
      "-c",
      [
        "import sys, json",
        "sys.path.insert(0, sys.argv[1])",
        "import test_dashboard as t",
        "from pathlib import Path",
        "ws = Path(sys.argv[2])",
        "t.seed_full_workspace(ws)",
        "p = ws / 'profile.json'",
        "d = json.loads(p.read_text(encoding='utf-8'))",
        "d['enabled_subjects'] = json.loads(sys.argv[3])",
        "p.write_text(json.dumps(d, ensure_ascii=False, indent=2) + '\\n', encoding='utf-8')",
        "s = ws / 'data' / 'major' / 'recite-store.json'",
        "m = json.loads(s.read_text(encoding='utf-8'))",
        "m.setdefault('batches', {})",
        "s.write_text(json.dumps(m, ensure_ascii=False), encoding='utf-8')",
      ].join("\n"),
      path.join(KAOYAN_REPO, "skills", "kaoyan-dashboard", "scripts"),
      ws,
      JSON.stringify(enabled),
    ],
    { env: { ...process.env, ...PY_ENV }, cwd: path.dirname(ws), encoding: "utf8" },
  );
  await rm(path.join(ws, "data", "vocab", ".grade-pending"), { recursive: true, force: true });
  return { workspace: ws, profilePath: path.join(ws, "profile.json") };
}

test("Batch-1 Python 修复：拒绝 .bat/.cmd、不缓存失败结果、WindowsApps 别名可达、major-feedback plan_id 校验", async () => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-fix-py-"));
  try {
    const batFile = path.join(tmp, "python.bat");
    const cmdFile = path.join(tmp, "python.cmd");
    await writeFile(batFile, "@echo off\r\nexit /b 0\r\n", "utf8");
    await writeFile(cmdFile, "@echo off\r\nexit /b 0\r\n", "utf8");

    assert.equal(await isExecutableCandidate(batFile, "win32"), false);
    assert.equal(await isExecutableCandidate(cmdFile, "win32"), false);
    invalidatePythonLaunchCache();
    const batLaunch = await resolvePythonLaunch({ platform: "win32", configuredPath: batFile });
    assert.equal(batLaunch.ok, false);
    assert.match(batLaunch.message, /\.bat|\.cmd|批处理/);

    if (process.platform === "win32") {
      const ws = await seedWorkspace(path.join(tmp, "ws"));
      const dataDir = path.join(tmp, "data");
      await mkdir(dataDir, { recursive: true });
      const store = new KaoyanConfigStore();
      await store.load(dataDir);
      const savedBat = await store.save({
        profilePath: ws.profilePath,
        skillsRoot: KAOYAN_REPO,
        pythonPath: batFile,
      });
      assert.equal(savedBat.ok, false);
      assert.match(savedBat.message, /\.bat|\.cmd|批处理/);

      const localAppData = process.env.LOCALAPPDATA;
      if (localAppData) {
        const alias = path.join(localAppData, "Microsoft", "WindowsApps", "python3.exe");
        if (existsSync(alias)) {
          assert.equal(await isExecutableCandidate(alias, "win32"), true);
        }
      }
    }

    const lateDir = path.join(tmp, "late-python-bin");
    invalidatePythonLaunchCache();
    const miss = await resolvePythonLaunch({
      platform: process.platform,
      env: { PATH: lateDir },
    });
    assert.equal(miss.ok, false);

    await symlink(
      path.dirname(REAL_PYTHON_EXE),
      lateDir,
      process.platform === "win32" ? "junction" : "dir",
    );
    const hitWithoutInvalidate = await resolvePythonLaunch({
      platform: process.platform,
      env: { PATH: lateDir },
    });
    assert.equal(hitWithoutInvalidate.ok, true, "失败结果不应被缓存：" + JSON.stringify(hitWithoutInvalidate));

    const validReq = parseActionRequest("major-feedback", {
      date: "2026-12-25",
      batch_id: "b1",
      plan_id: "p-001",
      entries: [{ id: "Q1", rating: "模糊", complete: true, expected_version: 1, issue: "漏点", raw: "" }],
    });
    assert.equal(validReq.ok, true);
    assert.equal(validReq.body.plan_id, "p-001");

    const badReq = parseActionRequest("major-feedback", {
      date: "2026-12-25",
      batch_id: "b1",
      plan_id: "   ",
      entries: [{ id: "Q1", rating: "模糊", complete: true, expected_version: 1, issue: "", raw: "" }],
    });
    assert.equal(badReq.ok, false);
  } finally {
    invalidatePythonLaunchCache();
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Batch-2 桥接 knownHash 缓存：未变化返回 unchanged 跳过整包，文件变化后回传新 model", async () => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-fix-hash-"));
  const services = [];
  try {
    const ws = await seedWorkspace(path.join(tmp, "ws"));
    const dataDir = path.join(tmp, "data");
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      path.join(dataDir, "kaoyan-config.json"),
      JSON.stringify({ profilePath: ws.profilePath, skillsRoot: KAOYAN_REPO }),
      "utf8",
    );
    const config = new KaoyanConfigStore();
    const service = new KaoyanService({ config, createBridge: () => new KaoyanBridge({ scriptPath: BRIDGE_PY }) });
    services.push(service);
    await service.reload(dataDir);
    const api = createKaoyanApiHandler(service);

    const firstRes = await api(new Request("workbench://app/api/kaoyan/model"));
    assert.equal(firstRes.status, 200);
    const firstModel = await firstRes.json();
    assert.equal(typeof firstModel.input_hash, "string");
    assert.ok(firstModel.tables);

    const unchangedGet = await api(
      new Request(`workbench://app/api/kaoyan/model?knownHash=${encodeURIComponent(firstModel.input_hash)}`),
    );
    assert.equal(unchangedGet.status, 200);
    const unchangedGetBody = await unchangedGet.json();
    assert.equal(unchangedGetBody.unchanged, true);
    assert.equal(unchangedGetBody.inspect.input_hash, firstModel.input_hash);
    assert.equal("tables" in unchangedGetBody, false);

    const unchangedPost = await api(
      new Request("workbench://app/api/kaoyan/refresh", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ knownHash: firstModel.input_hash }),
      }),
    );
    assert.equal(unchangedPost.status, 200);
    const unchangedPostBody = await unchangedPost.json();
    assert.equal(unchangedPostBody.unchanged, true);
    assert.equal("tables" in unchangedPostBody, false);

    const compatPost = await api(new Request("workbench://app/api/kaoyan/refresh", { method: "POST" }));
    assert.equal(compatPost.status, 200);
    const compatBody = await compatPost.json();
    assert.equal(compatBody.input_hash, firstModel.input_hash);
    assert.ok(compatBody.tables);

    const vocabCsv = path.join(ws.workspace, "data", "vocab", "vocab.csv");
    const rawCsv = await readFile(vocabCsv, "utf8");
    await writeFile(vocabCsv, rawCsv + "\n", "utf8");
    const changedPost = await api(
      new Request("workbench://app/api/kaoyan/refresh", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ knownHash: firstModel.input_hash }),
      }),
    );
    assert.equal(changedPost.status, 200);
    const changedBody = await changedPost.json();
    assert.notEqual(changedBody.unchanged, true);
    assert.ok(changedBody.tables);
    assert.notEqual(changedBody.input_hash, firstModel.input_hash);
  } finally {
    for (const svc of services) await svc.close().catch(() => undefined);
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Batch-2 LocalRuntime.runScheduled 定期清理 30 天过期废纸篓页面", async () => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-fix-sched-"));
  const runtime = await openLocalRuntime({
    dataDir: tmp,
    assetsDir: path.join(root, "apps", "web", "dist"),
    migrationsDir: path.join(root, "worker", "migrations"),
    mode: "prod",
    sqliteFileName: "workbench.sqlite",
  });
  try {
    const createRes = await runtime.fetch(
      new Request("http://local/api/pages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "待过期清理页", icon: null, parentId: null }),
      }),
    );
    assert.equal(createRes.status, 201);
    const page = await createRes.json();

    const delRes = await runtime.fetch(new Request(`http://local/api/pages/${page.id}`, { method: "DELETE" }));
    assert.equal(delRes.status, 200);

    const trashBefore = await (await runtime.fetch(new Request("http://local/api/trash"))).json();
    assert.ok(trashBefore.pages.some((item) => item.id === page.id), "删除后应进入废纸篓");

    await runtime.runScheduled(Date.now() + 31 * 24 * 60 * 60 * 1000);

    const trashAfter = await (await runtime.fetch(new Request("http://local/api/trash"))).json();
    assert.equal(trashAfter.pages.some((item) => item.id === page.id), false, "过期废纸篓页面应被彻底清除");
  } finally {
    await runtime.close();
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Batch-2 window-state 与 migrateDataDir 单元边界", async () => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-fix-winmig-"));
  try {
    const userData = path.join(tmp, "user");
    await mkdir(userData, { recursive: true });
    assert.equal(await readWindowState(userData), null);

    await writeWindowState(userData, { width: 1100, height: 740, x: 120, y: 80, maximized: false });
    assert.deepEqual(await readWindowState(userData), { width: 1100, height: 740, x: 120, y: 80, maximized: false });
    assert.equal(existsSync(path.join(userData, "desktop-settings.json")), false, "window-state 不得触碰 desktop-settings.json");

    const clamped = sanitizeWindowBounds(
      { width: 2400, height: 1500, x: 4000, y: 200, maximized: false },
      [{ x: 0, y: 0, width: 1920, height: 1040 }],
    );
    assert.deepEqual(clamped, { width: 1920, height: 1040, maximized: false });

    const fromDir = path.join(tmp, "from");
    const toEmpty = path.join(tmp, "to-empty");
    const toNonEmpty = path.join(tmp, "to-nonempty");
    const nestedChild = path.join(fromDir, "child");
    await mkdir(path.join(fromDir, "blobs"), { recursive: true });
    await mkdir(toEmpty, { recursive: true });
    await mkdir(toNonEmpty, { recursive: true });
    await mkdir(nestedChild, { recursive: true });
    await writeFile(path.join(fromDir, "workbench.sqlite"), "SQLITE_DATA", "utf8");
    await writeFile(path.join(fromDir, "blobs", "a.bin"), "BLOB_DATA", "utf8");
    await writeFile(path.join(fromDir, "html-registry.json"), '{"version":1,"entries":[]}', "utf8");
    await writeFile(path.join(toNonEmpty, "workbench.sqlite"), "EXISTING", "utf8");

    assert.equal((await migrateDataDir(fromDir, fromDir)).ok, false);
    assert.equal((await migrateDataDir(fromDir, nestedChild)).ok, false);
    assert.equal((await migrateDataDir(nestedChild, fromDir)).ok, false);
    const nonEmptyRes = await migrateDataDir(fromDir, toNonEmpty);
    assert.equal(nonEmptyRes.ok, false);
    assert.match(nonEmptyRes.message, /workbench\.sqlite/);
    assert.equal(readFileSync(path.join(toNonEmpty, "workbench.sqlite"), "utf8"), "EXISTING");

    const okRes = await migrateDataDir(fromDir, toEmpty);
    assert.equal(okRes.ok, true);
    assert.equal(readFileSync(path.join(toEmpty, "workbench.sqlite"), "utf8"), "SQLITE_DATA");
    assert.equal(readFileSync(path.join(toEmpty, "blobs", "a.bin"), "utf8"), "BLOB_DATA");
    assert.equal(readFileSync(path.join(toEmpty, "html-registry.json"), "utf8"), '{"version":1,"entries":[]}');
    assert.equal(existsSync(path.join(fromDir, "workbench.sqlite")), true, "源目录原文件应保留");
  } finally {
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Batch-2 Electron 实机：中文菜单、外链 openExternal 白名单、窗口尺寸记忆与「迁移并更换目录」", async () => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-fix-e2e-"));
  const dirA = path.join(tmp, "dir-a");
  const dirC = path.join(tmp, "dir-c");
  const sessions = [];
  try {
    await mkdir(dirA, { recursive: true });
    await mkdir(dirC, { recursive: true });
    await writeFile(path.join(dirA, "desktop-settings.json"), JSON.stringify({ dataDir: dirA }, null, 2) + "\n", "utf8");

    let session = await launchDesktopSession({
      userDataDir: dirA,
      env: { WORKBENCH_DISABLE_EXTERNAL_OPEN: "0" },
    });
    sessions.push(session);
    const { app, page } = session;
    await page.locator("nav.side").waitFor({ timeout: 15000 });

    const menuLabels = await app.evaluate(({ Menu }) =>
      (Menu.getApplicationMenu()?.items ?? []).map((item) => item.label),
    );
    assert.deepEqual(menuLabels, ["文件", "编辑", "视图", "窗口"]);

    await app.evaluate(({ shell }) => {
      globalThis.__openedExternals = [];
      shell.openExternal = async (url) => {
        globalThis.__openedExternals.push(url);
      };
    });
    assert.equal(await page.evaluate(() => window.open("https://example.com/study", "_blank") === null), true);
    assert.equal(await page.evaluate(() => window.open("file:///C:/Windows/win.ini", "_blank") === null), true);
    assert.equal(app.windows().length, 1);
    await until(
      async () => (await app.evaluate(() => globalThis.__openedExternals.length)) >= 1,
      "shell.openExternal should be called for https link",
    );
    const opened = await app.evaluate(() => globalThis.__openedExternals);
    assert.deepEqual(opened, ["https://example.com/study"]);

    const noteRes = await page.evaluate(async () => {
      const res = await fetch("/api/pages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "待迁移笔记", icon: null, parentId: null }),
      });
      return { status: res.status, body: await res.json() };
    });
    assert.equal(noteRes.status, 201);

    const pdfBytes = [...textPdf(1)];
    const pdfRes = await page.evaluate(async (bytes) => {
      const data = Uint8Array.from(bytes);
      const c = await fetch("/api/files", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "迁移资料.pdf", contentType: "application/pdf", byteCount: data.byteLength }),
      });
      const slot = await c.json();
      const p = await fetch(slot.uploadPath, { method: "PUT", headers: { "content-type": "application/pdf" }, body: data });
      return { status: p.status, id: slot.id };
    }, pdfBytes);
    assert.equal(pdfRes.status, 200);

    await page.evaluate(() => {
      window.location.hash = "#/settings";
    });
    await page.getByText("管理目录和镜像", { exact: true }).click();
    await page.getByRole("button", { name: "迁移并更换目录", exact: true }).waitFor({ timeout: 15000 });
    await app.evaluate(({ dialog }, target) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
    }, dirC);
    const navigated = page.waitForEvent("framenavigated", {
      predicate: (frame) => frame === page.mainFrame(),
      timeout: 15000,
    });
    await page.getByRole("button", { name: "迁移并更换目录", exact: true }).click();
    await navigated;
    await page.waitForLoadState("domcontentloaded");
    await page.locator("nav.side").waitFor({ timeout: 15000 });

    assert.equal(existsSync(path.join(dirC, "workbench.sqlite")), true);
    assert.equal(existsSync(path.join(dirA, "workbench.sqlite")), true);
    const migratedCheck = await page.evaluate(async (fileId) => {
      const pages = await (await fetch("/api/pages")).json();
      const fileRes = await fetch(`/api/files/${fileId}/content`);
      return {
        titles: (pages.pages ?? pages.items ?? pages).map((p) => p.title),
        fileStatus: fileRes.status,
        fileBytes: Array.from(new Uint8Array(await fileRes.arrayBuffer())),
      };
    }, pdfRes.id);
    assert.ok(migratedCheck.titles.includes("待迁移笔记"));
    assert.equal(migratedCheck.fileStatus, 200);
    assert.deepEqual(migratedCheck.fileBytes, pdfBytes);

    await page.evaluate(() => {
      window.location.hash = "#/settings";
    });
    await page.getByText("管理目录和镜像", { exact: true }).click();
    await page.getByRole("button", { name: "迁移并更换目录", exact: true }).waitFor({ timeout: 15000 });
    await app.evaluate(({ dialog }, target) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
    }, dirA);
    await page.getByRole("button", { name: "迁移并更换目录", exact: true }).click();
    const alert = page.locator('[data-desktop-data-dir] [role="alert"]');
    await alert.waitFor({ timeout: 15000 });
    assert.match(await alert.innerText(), /workbench\.sqlite/);
    assert.equal((await page.locator("[data-desktop-data-dir] .data-dir-path").innerText()).trim(), dirC);

    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.setBounds({ x: 140, y: 90, width: 1020, height: 700 });
    });
    await page.waitForTimeout(450);
    await session.close();

    const savedSettings = JSON.parse(readFileSync(path.join(dirA, "desktop-settings.json"), "utf8"));
    assert.deepEqual(savedSettings, { dataDir: dirC }, "desktop-settings.json 必须保持纯净");
    const savedWinState = JSON.parse(readFileSync(path.join(dirA, "window-state.json"), "utf8"));
    assert.ok(Math.abs(savedWinState.width - 1020) <= 20, JSON.stringify(savedWinState));
    assert.ok(Math.abs(savedWinState.height - 700) <= 20, JSON.stringify(savedWinState));

    session = await launchDesktopSession({ userDataDir: dirA });
    sessions.push(session);
    await session.page.locator("nav.side").waitFor({ timeout: 15000 });
    const restoredBounds = await session.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].getNormalBounds(),
    );
    assert.ok(Math.abs(restoredBounds.width - savedWinState.width) <= 20, JSON.stringify(restoredBounds));
    assert.ok(Math.abs(restoredBounds.height - savedWinState.height) <= 20, JSON.stringify(restoredBounds));
    await session.close();
  } finally {
    for (const s of sessions) await s.close().catch(() => undefined);
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Batch-2 舱 2 M3 写回体验修复：vocab 错因+repair 修复轮、major issue 写回、reading 非整数题号保护", async () => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-fix-m3ui-"));
  const sessions = [];
  try {
    const ws = await seedWorkspace(path.join(tmp, "ws"));
    const skillsCopy = path.join(tmp, "kaoyan-skills-copy");
    await cp(KAOYAN_REPO, skillsCopy, { recursive: true });

    const readingCsv = path.join(ws.workspace, "data", "reading", "errors.csv");
    const readingRaw = await readFile(readingCsv, "utf8");
    const sampleLine = readingRaw.trim().split("\n")[1];
    assert.ok(sampleLine);
    const cols = sampleLine.split(",");
    const headerCols = readingRaw.trim().split(/\r?\n/)[0].split(",");
    const itemIdx = headerCols.indexOf("item");
    assert.ok(itemIdx >= 0, `header missing item: ${headerCols.join(",")}`);
    cols[itemIdx] = "21-25";
    await writeFile(readingCsv, readingRaw.trimEnd() + "\n" + cols.join(",") + "\n", "utf8");

    const userDir = path.join(tmp, "user");
    await mkdir(userDir, { recursive: true });
    await writeFile(path.join(userDir, "desktop-settings.json"), JSON.stringify({ dataDir: userDir }, null, 2) + "\n", "utf8");
    await writeFile(
      path.join(userDir, "kaoyan-config.json"),
      JSON.stringify({ profilePath: ws.profilePath, skillsRoot: skillsCopy }, null, 2) + "\n",
      "utf8",
    );

    const session = await launchDesktopSession({ userDataDir: userDir });
    sessions.push(session);
    const { page } = session;
    await page.locator("nav.side").waitFor({ timeout: 15000 });
    await verifyFixture(page, ws.workspace);

    await openWritableVocabTab(page);
    await page.locator('[data-ky-row="vocab-0"] .ky-row-button').click();
    const drawer = page.locator("[data-ky-drawer]");
    await drawer.waitFor({ timeout: 15000 });
    await drawer.locator("[data-ky-vocab-error-type]").selectOption("熟词僻义");
    await drawer.locator('[data-ky-write-vocab="uncertain"]').click();
    await drawer.locator("[data-ky-write-done]").waitFor({ timeout: 30000 });
    assert.equal(await drawer.locator("[data-ky-vocab-phase]").getAttribute("data-ky-vocab-phase"), "repair");

    await drawer.locator('[data-ky-write-vocab="mastered"]').click();
    await until(
      async () => (await drawer.locator('[data-ky-vocab-phase="repair"]').count()) === 0,
      "repair 轮提交后应退出回炉并回到 first 轮",
    );

    const reviewLogLines = (await readFile(path.join(ws.workspace, "data", "vocab", "review_log.csv"), "utf8"))
      .trim()
      .split(/\r?\n/);
    const lastTwo = reviewLogLines.slice(-2);
    assert.ok(lastTwo[0].includes("first") && lastTwo[0].includes("熟词僻义"), "首轮日志应包含 error_type：" + lastTwo[0]);
    assert.ok(lastTwo[1].includes("repair"), "次轮日志应为 repair：" + lastTwo[1]);
    const logHeader = reviewLogLines[0].split(",");
    const sidIdx = logHeader.indexOf("session_id");
    assert.ok(sidIdx >= 0);
    assert.equal(lastTwo[0].split(",")[sidIdx], lastTwo[1].split(",")[sidIdx], "first 与 repair 应复用同一 session_id");
    await drawer.getByRole("button", { name: "关闭", exact: true }).click();

    await page.locator('[data-ky-tabs] [data-ky-subject="major"]').click();
    await page.locator('[data-ky-row="major-0"] .ky-row-button').click();
    await drawer.waitFor({ timeout: 15000 });
    await drawer.locator("[data-ky-major-issue]").fill("漏答第三点");
    await drawer.locator('[data-ky-write-major="模糊"]').click();
    await drawer.locator("[data-ky-write-done]").waitFor({ timeout: 30000 });
    const majorRaw = await readFile(path.join(ws.workspace, "data", "major", "recite-store.json"), "utf8");
    assert.ok(majorRaw.includes("漏答第三点"), "major store 应记录 issue 说明");
    await drawer.getByRole("button", { name: "关闭", exact: true }).click();

    await page.locator('[data-ky-tabs] [data-ky-subject="reading"]').click();
    const rangeRow = page.locator("[data-ky-row]").filter({ hasText: "21-25" }).first();
    await rangeRow.waitFor({ timeout: 15000 });
    await rangeRow.locator(".ky-row-button").click();
    await drawer.locator("[data-ky-reading-unsupported]").waitFor({ timeout: 15000 });
    assert.equal(await drawer.locator("[data-ky-write-reading]").count(), 0);
  } finally {
    for (const s of sessions) await s.close().catch(() => undefined);
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

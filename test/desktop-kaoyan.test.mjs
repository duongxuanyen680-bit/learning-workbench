import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { launchDesktopSession, listProcesses, resolveKaoyanRepo, resolvePythonBin } from "../scripts/desktop-session.mjs";
import { realTmpdir } from "../scripts/test-helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixturesDir = path.join(root, "test", "fixtures", "html-stand");
const KAOYAN_REPO = resolveKaoyanRepo();
const PYTHON_BIN = resolvePythonBin();
const DASHBOARD_PY = path.join(KAOYAN_REPO, "skills", "kaoyan-dashboard", "scripts", "dashboard.py");
const PY_ENV = { PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" };
const TEST_DATE = "2026-12-25";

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
  throw new Error(last ? message + ": " + last : message);
}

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

async function createKaoyanFixture(baseDir) {
  const ws = path.join(baseDir, "kaoyan-ws");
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
        "d['enabled_subjects'] = ['math', 'vocab', 'reading', 'writing', 'major']",
        "p.write_text(json.dumps(d, ensure_ascii=False, indent=2) + '\\n', encoding='utf-8')",
        "(ws / 'data' / 'politics' / 'SENTINEL_DISABLED.txt').write_text('disabled subject sentinel\\n', encoding='utf-8')",
      ].join("\n"),
      path.join(KAOYAN_REPO, "skills", "kaoyan-dashboard", "scripts"),
      ws,
    ],
    { env: { ...process.env, ...PY_ENV }, cwd: baseDir, encoding: "utf8" },
  );
  return { workspace: ws, profilePath: path.join(ws, "profile.json") };
}

async function treeSha256(dir) {
  const out = {};
  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full);
      if (entry.isDirectory()) {
        out[rel + "/"] = "dir";
        await walk(full);
      } else if (entry.isSymbolicLink()) {
        out[rel] = "symlink";
      } else {
        out[rel] = createHash("sha256").update(await readFile(full)).digest("hex");
      }
    }
  }
  await walk(dir);
  return out;
}

function cliInspect(profilePath) {
  return JSON.parse(
    execFileSync(PYTHON_BIN, ["-B", DASHBOARD_PY, "inspect", "--config", profilePath, "--now", TEST_DATE, "--format", "json"], {
      env: { ...process.env, ...PY_ENV },
      encoding: "utf8",
    }),
  );
}

/** 系统里所有命令行含 kaoyan-bridge.py 的进程。 */
function bridgeProcesses() {
  return listProcesses("kaoyan-bridge.py");
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function prepareUserData(dir, dataDir) {
  await mkdir(dir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dir, "desktop-settings.json"), JSON.stringify({ dataDir }, null, 2) + "\n", "utf8");
}

test("桌面端舱 2：未配置与 Python 缺失降级、inspect 一致、local-html 403、切换目录回收旧桥接进程", async () => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-kaoyan-e2e-"));
  const sessions = [];
  const baselineBridges = new Set(bridgeProcesses().map((p) => p.pid));
  const ownBridges = () => bridgeProcesses().filter((p) => !baselineBridges.has(p.pid));
  try {
    const fixture = await createKaoyanFixture(tmp);
    const before = { fixture: await treeSha256(fixture.workspace), repo: await treeSha256(KAOYAN_REPO) };
    const expected = cliInspect(fixture.profilePath);

    // 1. 未配置
    const userU = path.join(tmp, "user-unconfigured");
    await prepareUserData(userU, userU);
    let session = await launchDesktopSession({ userDataDir: userU });
    sessions.push(session);
    await waitForShell(session.page);
    assert.deepEqual(await api(session.page, "/api/kaoyan/status"), {
      status: 200,
      body: { state: "unconfigured" },
      text: JSON.stringify({ state: "unconfigured" }),
    });
    assert.equal((await api(session.page, "/api/pages")).status, 200);
    assert.equal((await api(session.page, "/api/kaoyan/status", { method: "POST" })).status, 405);
    assert.equal((await api(session.page, "/api/kaoyan/unknown")).status, 404);
    assert.deepEqual(ownBridges(), [], "未配置时不应有桥接进程");
    await session.close();

    // 2. Python 缺失
    const userM = path.join(tmp, "user-nopython");
    const dataM = path.join(tmp, "data-nopython");
    await prepareUserData(userM, dataM);
    await writeFile(
      path.join(dataM, "kaoyan-config.json"),
      JSON.stringify({ profilePath: fixture.profilePath, skillsRoot: KAOYAN_REPO }),
      "utf8",
    );
    const emptyBin = path.join(tmp, "empty-bin");
    await mkdir(emptyBin, { recursive: true });
    session = await launchDesktopSession({ userDataDir: userM, env: { PATH: emptyBin, } });
    sessions.push(session);
    await waitForShell(session.page);
    const missing = await api(session.page, "/api/kaoyan/status");
    assert.equal(missing.status, 200);
    assert.equal(missing.body.state, "python-missing", missing.text);
    assert.equal((await api(session.page, "/api/kaoyan/model")).body.state, "python-missing");
    assert.equal((await api(session.page, "/api/pages")).status, 200);
    await session.close();

    // 3. 目录 A 已配置
    const userA = path.join(tmp, "user-a");
    const dirA = path.join(tmp, "data-a");
    const dirB = path.join(tmp, "data-b");
    await prepareUserData(userA, dirA);
    await mkdir(dirB, { recursive: true });
    await writeFile(
      path.join(dirA, "kaoyan-config.json"),
      JSON.stringify({ profilePath: fixture.profilePath, skillsRoot: KAOYAN_REPO }, null, 2),
      "utf8",
    );
    session = await launchDesktopSession({
      userDataDir: userA,
      env: { WORKBENCH_ALLOW_TEST_CLOCK: "1", WORKBENCH_TEST_DATE: TEST_DATE },
    });
    sessions.push(session);
    const { app, page } = session;
    await waitForShell(page);

    const status = await api(page, "/api/kaoyan/status");
    assert.equal(status.status, 200);
    assert.equal(status.body.state, "ready", status.text);
    assert.deepEqual(status.body.inspect, expected);
    const model = await api(page, "/api/kaoyan/model");
    assert.equal(model.status, 200);
    assert.deepEqual(model.body.enabled_subjects, expected.enabled_subjects);
    assert.deepEqual(model.body.subject_status, expected.subject_status);
    assert.deepEqual(
      Object.fromEntries(Object.entries(model.body.tables).map(([k, rows]) => [k, rows.length])),
      expected.counts,
    );
    assert.deepEqual(model.body.quality_warnings, expected.quality_warnings);
    assert.equal(model.body.input_hash, expected.input_hash);
    const refreshed = await api(page, "/api/kaoyan/refresh", { method: "POST" });
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.body.input_hash, expected.input_hash);

    const bridgesA = ownBridges();
    const pidSetA = new Set(bridgesA.map((p) => p.pid));
    // Windows venv 启动器（PEP 397）会衍生一个底层 python.exe 子进程，按根进程计数应恰为 1。
    const rootBridgesA = bridgesA.filter((p) => !pidSetA.has(p.ppid));
    assert.equal(rootBridgesA.length, 1, "目录 A 应恰有一个桥接根进程：" + JSON.stringify(bridgesA));
    const pidsA = bridgesA.map((p) => p.pid);

    // 4. 舱 3 local-html iframe 请求 /api/kaoyan/* 得到 403
    const standDir = path.join(tmp, "stand");
    await mkdir(standDir, { recursive: true });
    const standFile = path.join(standDir, "dashboard.html");
    await copyFile(path.join(fixturesDir, "dashboard.html"), standFile);
    await copyFile(path.join(fixturesDir, "stamp.js"), path.join(standDir, "stamp.js"));
    await page.locator('nav a[href="#/html"]').click();
    await page.getByRole("heading", { level: 1, name: "展台", exact: true }).waitFor({ timeout: 15000 });
    await app.evaluate(({ dialog }, stub) => {
      dialog.showOpenDialog = async () => stub;
    }, { canceled: false, filePaths: [standFile] });
    await page.getByRole("button", { name: "登记文件", exact: true }).click();
    const item = page.locator("[data-html-entry-list] li").filter({ hasText: "dashboard" });
    await item.waitFor({ timeout: 15000 });
    const entryId = await item.getAttribute("data-entry-id");
    assert.ok(entryId);
    let frame = null;
    await until(async () => {
      frame = page.frames().find((f) => f.url().startsWith("local-html://" + entryId + "/")) ?? null;
      return frame !== null;
    }, "local-html iframe 未加载");
    const probe = await frame.evaluate(async () => {
      const out = {};
      for (const [key, url, init] of [
        ["status", "workbench://app/api/kaoyan/status", undefined],
        ["model", "workbench://app/api/kaoyan/model", undefined],
        ["refresh", "workbench://app/api/kaoyan/refresh", { method: "POST" }],
      ]) {
        try {
          const res = await fetch(url, init);
          out[key] = { status: res.status, text: await res.text() };
        } catch (err) {
          out[key] = { status: "FETCH_THREW", text: String(err) };
        }
      }
      return out;
    });
    for (const key of ["status", "model", "refresh"]) {
      assert.ok(probe[key].status === 403 || probe[key].status === "FETCH_THREW", key + " 应为 403 或 FETCH_THREW，实际 " + JSON.stringify(probe[key]));
      assert.equal(probe[key].text.includes("input_hash"), false);
    }
    assert.equal((await api(page, "/api/kaoyan/status")).body.state, "ready", "主框架仍可访问");

    // 5. 切换到未配置的目录 B：status 反映 B，A 的桥接进程退出
    await app.evaluate(({ dialog }, stub) => {
      dialog.showOpenDialog = async () => stub;
    }, { canceled: false, filePaths: [dirB] });
    await page.evaluate(() => {
      window.location.hash = "#/settings";
    });
    await page.getByRole("heading", { level: 1, name: "设置", exact: true }).waitFor({ timeout: 15000 });
    const navigated = page.waitForEvent("framenavigated", {
      predicate: (f) => f === page.mainFrame(),
      timeout: 15000,
    });
    await page.getByText("管理目录和镜像", { exact: true }).click();
    await page.getByRole("button", { name: "更换目录", exact: true }).click();
    await navigated;
    await page.waitForLoadState("domcontentloaded");
    await waitForShell(page);
    const statusB = await api(page, "/api/kaoyan/status");
    assert.deepEqual(statusB.body, { state: "unconfigured" }, statusB.text);
    await until(async () => pidsA.every((pid) => !pidAlive(pid)), "切换目录后 A 的桥接进程仍在");
    assert.deepEqual(ownBridges(), []);
    assert.equal((await api(page, "/api/pages")).status, 200);

    // 6. 退出应用后无残留桥接进程
    await session.close();
    await until(async () => ownBridges().length === 0, "退出后仍有桥接进程");

    assert.deepEqual(await treeSha256(fixture.workspace), before.fixture, "夹具目录发生变化");
    assert.deepEqual(await treeSha256(KAOYAN_REPO), before.repo, "kaoyan-skills 发生变化");
  } finally {
    for (const s of sessions) {
      await s.close().catch(() => undefined);
    }
    for (const p of ownBridges()) {
      try {
        process.kill(p.pid, "SIGKILL");
      } catch {
        // gone
      }
    }
    await rm(tmp, { recursive: true, force: true });
  }
});

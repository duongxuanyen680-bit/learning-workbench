import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { collectProcessTree, launchDesktopSession, listProcesses, resolveKaoyanRepo, resolvePythonBin } from "../scripts/desktop-session.mjs";
import { TEXT_WORD, textPdf } from "../scripts/pdf-text-fixture.mjs";
import { createPythonAuditWrapper, createTestArtifactsDir, realTmpdir, shouldKeepTestArtifacts } from "../scripts/test-helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixturesDir = path.join(root, "test", "fixtures", "html-stand");
const KAOYAN_REPO = resolveKaoyanRepo();
const PYTHON_BIN = resolvePythonBin();
const REAL_PYTHON_EXE = execFileSync(PYTHON_BIN, ["-B", "-c", "import sys; print(sys.executable)"], {
  encoding: "utf8",
  env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" },
}).trim();
const DASHBOARD_SCRIPTS = path.join(KAOYAN_REPO, "skills", "kaoyan-dashboard", "scripts");
const DASHBOARD_PY = path.join(DASHBOARD_SCRIPTS, "dashboard.py");
const PY_ENV = { PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" };
const TEST_DATE = "2026-12-25";
const SHOTS = createTestArtifactsDir("m2-acceptance");
const INSPECT_KEYS = [
  "workspace",
  "as_of",
  "enabled_subjects",
  "subject_status",
  "counts",
  "weekly_sheets",
  "quality_warnings",
  "input_hash",
];
const VIEWS = [
  ["今天", "#/today", "[data-ky-card]"],
  ["趋势", "#/trend", "[data-ky-heat]"],
  ["薄弱点", "#/weak", "[data-ky-weakness]"],
  ["技能题库", "#/skills", "[data-ky-tabs]"],
];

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

/** 在窗口里计时一次保存请求，返回状态码、响应体与窗口内测得的毫秒数。 */
function timedApi(page, pathname, init) {
  return page.evaluate(
    async ({ pathname, init }) => {
      const started = performance.now();
      const response = await fetch(pathname, init);
      const text = await response.text();
      return { status: response.status, text, ms: performance.now() - started };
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

async function gotoHash(page, hash) {
  await page.evaluate((value) => {
    window.location.hash = value;
  }, hash);
}

async function stubDialog(app, filePath) {
  await app.evaluate(({ dialog }, stub) => {
    dialog.showOpenDialog = async () => stub;
  }, { canceled: false, filePaths: [filePath] });
}

async function prepareUserData(dir, dataDir) {
  await mkdir(dir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dir, "desktop-settings.json"), JSON.stringify({ dataDir }, null, 2) + "\n", "utf8");
}

/** 临时只读夹具：完整种子工作区，启用 math/vocab/reading/writing/major，政治停用并放哨兵。 */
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
        "(ws / 'data' / 'politics').mkdir(parents=True, exist_ok=True)",
        "(ws / 'data' / 'politics' / 'SENTINEL_DISABLED.txt').write_text('disabled subject sentinel\\n', encoding='utf-8')",
      ].join("\n"),
      DASHBOARD_SCRIPTS,
      ws,
    ],
    { env: { ...process.env, ...PY_ENV }, cwd: baseDir, encoding: "utf8" },
  );
  return {
    workspace: ws,
    profilePath: path.join(ws, "profile.json"),
    disabledDir: path.join(ws, "data", "politics"),
  };
}

async function writeKaoyanConfig(dataDir, profilePath) {
  await writeFile(
    path.join(dataDir, "kaoyan-config.json"),
    JSON.stringify({ profilePath, skillsRoot: KAOYAN_REPO }, null, 2),
    "utf8",
  );
}

function cliInspect(profilePath) {
  return JSON.parse(
    execFileSync(PYTHON_BIN, ["-B", DASHBOARD_PY, "inspect", "--config", profilePath, "--now", TEST_DATE, "--format", "json"], {
      env: { ...process.env, ...PY_ENV },
      encoding: "utf8",
    }),
  );
}

/** 全树 SHA-256：文件内容哈希，目录与符号链接也记入，能发现新增或删除。 */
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

function processesMatching(needle) {
  return listProcesses(needle).map((item) => item.pid);
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 用 sys.addaudithook 记录对停用科目目录的访问，再转交真正的脚本。 */
async function writeAuditWrapper(baseDir, auditLog, disabledDir) {
  const wrapped = await createPythonAuditWrapper(baseDir, REAL_PYTHON_EXE, { audit: true });
  const env = {
    WORKBENCH_KAOYAN_PYTHON: wrapped.pythonBin,
    WORKBENCH_ALLOW_TEST_CLOCK: "1",
    WORKBENCH_TEST_DATE: TEST_DATE,
    KAOYAN_AUDIT_LOG: auditLog,
    KAOYAN_DISABLED_DIR: disabledDir,
    ...PY_ENV,
  };
  if (wrapped.siteDir !== null) {
    env.PYTHONPATH = process.env.PYTHONPATH
      ? `${wrapped.siteDir}${path.delimiter}${process.env.PYTHONPATH}`
      : wrapped.siteDir;
  }
  return env;
}

function auditHits(auditLog) {
  return existsSync(auditLog) ? readFileSync(auditLog, "utf8").trim() : "";
}

async function openView(page, [title, hash, ready]) {
  await gotoHash(page, hash);
  await page.locator('[data-ky-view="' + title + '"]').waitFor({ timeout: 15000 });
  await page.locator(ready).first().waitFor({ timeout: 15000 });
}

async function attrs(page, selector, name) {
  return page.locator(selector).evaluateAll((nodes, attr) => nodes.map((n) => n.getAttribute(attr)), name);
}

async function overflow(page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const main = document.querySelector("main");
    return {
      doc: doc.scrollWidth - doc.clientWidth,
      body: document.body.scrollWidth - document.body.clientWidth,
      main: main ? main.scrollWidth - main.clientWidth : 0,
      width: window.innerWidth,
    };
  });
}

/** 在窗口内用界面新建笔记并输入正文，返回页面 id。 */
async function createNoteInUi(page, title, body) {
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
  let id = null;
  await until(async () => {
    const found = (await api(page, "/api/pages")).body.pages.find((item) => item.title === title);
    id = found?.id ?? null;
    return id !== null;
  }, "页面已保存: " + title);
  await until(async () => (await api(page, "/api/pages/" + id + "/blocks")).text.includes(body), "正文已保存: " + body);
  return id;
}

function assertNoBom(bytes, label) {
  assert.ok(bytes.length > 0, label + " 为空");
  assert.notEqual(bytes[0], 0xef, label + " 不应带 BOM");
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
      if (data[index] < 250 || data[index + 1] < 250 || data[index + 2] < 250) {
        return true;
      }
    }
    return false;
  });
}

function findLocalHtmlFrame(page, entryId) {
  return page.frames().find((frame) => frame.url().startsWith("local-html://" + entryId + "/")) ?? null;
}

function createBridgeTracker() {
  const launchedRootPids = new Set();
  const trackedBridgePids = new Set();
  const registerSession = (session) => {
    const pid = session?.app?.process()?.pid;
    if (Number.isInteger(pid)) launchedRootPids.add(pid);
  };
  const treePids = () => {
    const set = new Set();
    for (const rootPid of launchedRootPids) {
      try {
        for (const pid of collectProcessTree(rootPid)) set.add(pid);
      } catch {
        // root already exited
      }
    }
    return set;
  };
  const ownBridgeProcs = () => {
    const tree = treePids();
    const matched = listProcesses("kaoyan-bridge.py").filter(
      (p) => tree.has(p.pid) || tree.has(p.ppid) || trackedBridgePids.has(p.pid),
    );
    for (const p of matched) trackedBridgePids.add(p.pid);
    return matched;
  };
  const ownBridges = () => ownBridgeProcs().map((p) => p.pid);
  return { registerSession, ownBridgeProcs, ownBridges };
}

test("M2 硬验收 1+2+5：舱 2 与 CLI 逐项一致、全树 SHA-256 零变化、停用科目零访问、三档布局无溢出", async (t) => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-m2-accept-cabin2-"));
  const sessions = [];
  const tracker = createBridgeTracker();
  const ownBridges = tracker.ownBridges;
  try {
    const fixture = await createKaoyanFixture(tmp);
    // 硬验收 2：SHA-256 基线必须在 cliInspect、启动桌面与任何舱 2 读取之前采集
    const fixtureBefore = await treeSha256(fixture.workspace);
    const repoBefore = await treeSha256(KAOYAN_REPO);
    const expected = cliInspect(fixture.profilePath);
    assert.equal(expected.enabled_subjects.includes("politics"), false);
    const auditLog = path.join(tmp, "audit.log");
    const auditEnv = await writeAuditWrapper(tmp, auditLog, fixture.disabledDir);
    const userA = path.join(tmp, "user-a");
    const dataA = path.join(tmp, "data-a");
    await prepareUserData(userA, dataA);
    await writeKaoyanConfig(dataA, fixture.profilePath);

    const session = await launchDesktopSession({ userDataDir: userA, env: auditEnv });
    tracker.registerSession(session);
    sessions.push(session);
    const { page } = session;
    await waitForShell(page);
    await dismissFirstLaunchIfPresent(page);

    // 硬验收 1：status.inspect 与 CLI 逐项相等
    const status = await api(page, "/api/kaoyan/status");
    assert.equal(status.status, 200);
    assert.equal(status.body.state, "ready", status.text);
    for (const key of INSPECT_KEYS) {
      assert.deepEqual(status.body.inspect[key], expected[key], "inspect." + key + " 与 CLI 不一致");
    }
    assert.deepEqual(Object.keys(status.body.inspect).filter((k) => INSPECT_KEYS.includes(k)).sort(), [...INSPECT_KEYS].sort());
    const model = (await api(page, "/api/kaoyan/model")).body;
    assert.deepEqual(model.enabled_subjects, expected.enabled_subjects);
    assert.deepEqual(model.subject_status, expected.subject_status);
    assert.deepEqual(Object.fromEntries(Object.entries(model.tables).map(([k, rows]) => [k, rows.length])), expected.counts);
    assert.deepEqual(model.quality_warnings, expected.quality_warnings);
    assert.equal(model.weekly.sheets.length, expected.weekly_sheets, "周复盘份数应与 CLI weekly_sheets 一致");
    const enabled = expected.enabled_subjects;

    // 硬验收 1：四个视图渲染启用科目、告警，且不出现停用的政治
    const seen = {};
    for (const view of VIEWS) {
      await openView(page, view);
      const text = await page.locator("main").innerText();
      assert.equal(text.includes("政治"), false, view[0] + " 不应显示政治");
      const warnings = await page.locator('[data-ky-view="' + view[0] + '"] .ky-warnings li').allInnerTexts();
      assert.deepEqual(warnings, expected.quality_warnings, view[0] + " 的质量提示应与 CLI 一致");
      seen[view[0]] = text;
    }
    await openView(page, VIEWS[0]);
    const cards = await attrs(page, "[data-ky-card]", "data-ky-card");
    assert.deepEqual(cards, enabled, "今天的科目卡片应等于启用科目");
    for (const subject of enabled) {
      assert.equal(expected.subject_status[subject], "ok");
    }
    await openView(page, VIEWS[1]);
    const trends = await attrs(page, "[data-ky-trend]", "data-ky-trend");
    for (const subject of trends) {
      assert.ok(enabled.includes(subject), "趋势出现未启用科目 " + subject);
    }
    assert.ok(trends.includes("math"), "趋势应包含数学");
    await openView(page, VIEWS[2]);
    const weaknesses = await attrs(page, "[data-ky-weakness]", "data-ky-weakness");
    for (const subject of weaknesses) {
      assert.ok(enabled.includes(subject), "薄弱点出现未启用科目 " + subject);
    }
    assert.ok(weaknesses.length > 0);
    await openView(page, VIEWS[3]);
    const tabs = await attrs(page, "[data-ky-tabs] [data-ky-subject]", "data-ky-subject");
    assert.deepEqual(tabs, enabled, "技能题库 tab 应等于启用科目");
    const rowsBySubject = {};
    for (const subject of enabled) {
      await page.locator('[data-ky-tabs] [data-ky-subject="' + subject + '"]').click();
      await until(async () => (await page.locator('[data-ky-tabs] [aria-selected="true"]').getAttribute("data-ky-subject")) === subject, "切换 tab " + subject);
      rowsBySubject[subject] = await page.locator("[data-ky-row]").count();
    }
    assert.deepEqual(rowsBySubject, expected.counts, "各科题库行数应与 CLI counts 一致");
    t.diagnostic("硬验收 1：status.inspect 8 项与 CLI 相等；今天卡片 " + JSON.stringify(cards) + "；趋势 " + JSON.stringify(trends) + "；薄弱点 " + JSON.stringify(weaknesses) + "；题库 tab " + JSON.stringify(tabs) + "；各科题库行数 " + JSON.stringify(rowsBySubject) + "；CLI counts " + JSON.stringify(expected.counts) + "；告警 " + expected.quality_warnings.length + " 条");

    // 硬验收 2：薄弱点下钻、抽屉渲染/源码切换、展开答案、复制到我的笔记
    await openView(page, VIEWS[2]);
    const bar = page.locator('[data-ky-weakness="reading"] [data-ky-weak-bar]').first();
    await bar.waitFor({ timeout: 15000 });
    const members = (await bar.getAttribute("data-ky-members")).split(",");
    await bar.click();
    await page.locator("[data-ky-member-chip]").waitFor({ timeout: 15000 });
    await until(async () => (await page.locator("[data-ky-row]").count()) === members.length, "下钻行数应等于 members 数");
    await page.locator("[data-ky-member-chip] a").click();
    await page.locator("[data-ky-member-chip]").waitFor({ state: "detached", timeout: 15000 });

    await page.locator('[data-ky-tabs] [data-ky-subject="math"]').click();
    await page.locator('[data-ky-row="math-0"] .ky-row-button').click();
    const drawer = page.locator("[data-ky-drawer]");
    await drawer.waitFor({ timeout: 15000 });
    await drawer.locator("[data-ky-rendered] .katex").first().waitFor({ timeout: 15000 });
    await drawer.locator("[data-ky-answer-toggle]").click();
    await drawer.locator('[aria-label="答案与复盘"] [data-ky-rendered]').waitFor({ timeout: 15000 });
    await drawer.getByRole("button", { name: "源码", exact: true }).click();
    await drawer.locator("[data-ky-source]").first().waitFor({ timeout: 15000 });
    await drawer.getByRole("button", { name: "渲染", exact: true }).click();
    await drawer.locator("[data-ky-rendered]").first().waitFor({ timeout: 15000 });

    // 硬验收 5：浅色 1280、深色 1280、560px，四视图 + 打开的抽屉
    await mkdir(SHOTS, { recursive: true });
    const overflows = {};
    const layouts = [
      ["light-1280", "light", 1280],
      ["dark-1280", "dark", 1280],
      ["560", "light", 560],
    ];
    for (const [label, scheme, width] of layouts) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height: 860 });
      for (const view of VIEWS) {
        await openView(page, view);
        if (view[0] === "技能题库") {
          await page.locator('[data-ky-tabs] [data-ky-subject="math"]').click();
          await page.locator('[data-ky-row="math-0"] .ky-row-button').click();
          await drawer.waitFor({ timeout: 15000 });
        }
        const result = await overflow(page);
        overflows[label + " " + view[0] + (view[0] === "技能题库" ? "+抽屉" : "")] = result;
        if (width === 560) {
          assert.ok(result.width <= 600, label + " 视口宽度异常 " + result.width);
        }
        await page.waitForTimeout(300); // 等窄屏侧栏收起动画结束再截图
        await page.screenshot({ path: path.join(SHOTS, label + "-" + view[1].slice(2) + ".png") });
        if (view[0] === "技能题库") {
          await page.keyboard.press("Escape");
          await drawer.waitFor({ state: "detached", timeout: 15000 });
        }
      }
    }
    t.diagnostic("硬验收 5：overflow " + JSON.stringify(overflows));
    for (const [label, result] of Object.entries(overflows)) {
      assert.ok(result.doc <= 0, label + " 文档横向溢出 " + JSON.stringify(result));
      assert.ok(result.body <= 0, label + " body 横向溢出 " + JSON.stringify(result));
      assert.ok(result.main <= 0, label + " main 横向溢出 " + JSON.stringify(result));
    }
    await page.setViewportSize({ width: 1280, height: 860 });

    // 复制到我的笔记
    await openView(page, VIEWS[3]);
    await page.locator('[data-ky-tabs] [data-ky-subject="math"]').click();
    await page.locator('[data-ky-row="math-0"] .ky-row-button').click();
    await drawer.waitFor({ timeout: 15000 });
    await drawer.locator("[data-ky-copy]").click();
    await drawer.locator("[data-ky-copy-done] a").waitFor({ timeout: 15000 });
    const href = await drawer.locator("[data-ky-copy-done] a").getAttribute("href");
    const copiedId = decodeURIComponent(href.replace("#/library/", ""));
    await until(() => existsSync(path.join(dataA, "mirror", "pages", copiedId + ".md")), "复制的笔记未镜像", 2000);

    tracker.ownBridgeProcs();
    await session.close();
    await until(() => ownBridges().length === 0, "退出后仍有桥接进程");

    const fixtureAfter = await treeSha256(fixture.workspace);
    const repoAfter = await treeSha256(KAOYAN_REPO);
    assert.deepEqual(fixtureAfter, fixtureBefore, "夹具目录发生变化");
    assert.deepEqual(repoAfter, repoBefore, "kaoyan-skills 发生变化");
    const hits = auditHits(auditLog);
    assert.equal(hits, "", "停用科目目录被访问：\n" + hits);
    t.diagnostic("硬验收 2：夹具 " + Object.keys(fixtureBefore).length + " 项、kaoyan-skills " + Object.keys(repoBefore).length + " 项 SHA-256 前后一致；停用目录 audit 记录为空");

    // 阳性对照：启用全部科目时钩子必须记录到 politics 目录访问，证明钩子有效
    const allEnabled = path.join(fixture.workspace, "profile-all.json");
    const profileObj = JSON.parse(await readFile(fixture.profilePath, "utf8"));
    profileObj.enabled_subjects = ["math", "vocab", "reading", "writing", "politics", "major"];
    await writeFile(allEnabled, JSON.stringify(profileObj), "utf8");
    const userC = path.join(tmp, "user-control");
    const dataC = path.join(tmp, "data-control");
    await prepareUserData(userC, dataC);
    await writeKaoyanConfig(dataC, allEnabled);
    const control = await launchDesktopSession({ userDataDir: userC, env: auditEnv });
    tracker.registerSession(control);
    sessions.push(control);
    await waitForShell(control.page);
    assert.equal((await api(control.page, "/api/kaoyan/status")).body.state, "ready");
    tracker.ownBridgeProcs();
    await control.close();
    await until(() => ownBridges().length === 0, "阳性对照退出后仍有桥接进程");
    assert.ok(auditHits(auditLog).toLowerCase().includes(fixture.disabledDir.toLowerCase()), "阳性对照未触发 audit hook，钩子无效");
    t.diagnostic("硬验收 2：阳性对照 audit 记录 " + auditHits(auditLog).split("\n").length + " 行，钩子有效");
  } finally {
    tracker.ownBridgeProcs();
    for (const s of sessions) {
      await s.close().catch(() => undefined);
    }
    for (const pid of ownBridges()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // gone
      }
    }
    await rm(tmp, { recursive: true, force: true });
    if (!shouldKeepTestArtifacts()) await rm(SHOTS, { recursive: true, force: true });
  }
});

test("M2 硬验收 3：拦截全部外部 http(s) 请求后，数学公式、PDF、HTML 展台仍离线渲染", async (t) => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-m2-accept-offline-"));
  const sessions = [];
  try {
    const fixture = await createKaoyanFixture(tmp);
    const userA = path.join(tmp, "user-a");
    const dataA = path.join(tmp, "data-a");
    await prepareUserData(userA, dataA);
    await writeKaoyanConfig(dataA, fixture.profilePath);
    const cockpitDir = path.join(tmp, "cockpit");
    await mkdir(cockpitDir, { recursive: true });
    const cockpitFile = path.join(cockpitDir, "考研驾驶舱.html");
    await copyFile(path.join(fixturesDir, "dashboard.html"), cockpitFile);
    await copyFile(path.join(fixturesDir, "stamp.js"), path.join(cockpitDir, "stamp.js"));

    const session = await launchDesktopSession({ userDataDir: userA });
    sessions.push(session);
    const { app, page } = session;
    await waitForShell(page);
    await dismissFirstLaunchIfPresent(page);

    // 主进程侧记录所有发往网络栈的请求；渲染进程侧拦截并中止所有 http(s) 请求
    await app.evaluate(({ session: electronSession }) => {
      globalThis.__m2Requests = [];
      electronSession.defaultSession.webRequest.onBeforeRequest((details, callback) => {
        globalThis.__m2Requests.push(details.url);
        callback({});
      });
    });
    const blocked = [];
    await page.route(/^https?:\/\//, async (route) => {
      blocked.push(route.request().url());
      await route.abort("internetdisconnected");
    });

    // 数学公式：舱 2 抽屉 KaTeX
    await gotoHash(page, "#/skills");
    await page.locator('[data-ky-tabs] [data-ky-subject="math"]').waitFor({ timeout: 15000 });
    await page.locator('[data-ky-row="math-0"] .ky-row-button').click();
    const drawer = page.locator("[data-ky-drawer]");
    await drawer.waitFor({ timeout: 15000 });
    await drawer.locator('[aria-label="题干"] .katex').first().waitFor({ timeout: 15000 });
    await drawer.locator("[data-ky-answer-toggle]").click();
    await drawer.locator(".ky-md-formula-block .katex-display").first().waitFor({ timeout: 15000 });
    const drawerKatex = await drawer.locator(".katex").count();
    const katexFont = await drawer.locator(".katex .katex-html").first().evaluate((el) => getComputedStyle(el).fontFamily).catch(() => "");
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "detached", timeout: 15000 });

    // 数学公式：舱 1 笔记里的 mathBlock
    const note = await api(page, "/api/pages", jsonInit("POST", { title: "离线公式笔记", icon: null, parentId: null }));
    assert.equal(note.status, 201, note.text);
    const put = await api(page, "/api/pages/" + note.body.id + "/blocks", jsonInit("PUT", {
      upserts: [{ id: "m2-offline-math", parentBlockId: null, sortKey: "a0", type: "mathBlock", props: {}, content: "\\int_0^1 x^2\\,dx", baseVersion: null }],
      deletes: [],
    }));
    assert.equal(put.status, 200, put.text);
    await gotoHash(page, "#/library/" + encodeURIComponent(note.body.id));
    await page.locator(".bn-editor .katex").first().waitFor({ timeout: 15000 });
    const cabin1Katex = await page.locator(".bn-editor .katex").count();

    // PDF：拖入笔记上传，打开文件页渲染 canvas，并全文检索命中正文
    await page.locator(".page-editor").evaluate((element, bytes) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(bytes)], "M2离线资料.pdf", { type: "application/pdf" }));
      for (const type of ["dragover", "drop"]) {
        const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer });
        if (!event.dataTransfer) {
          Object.defineProperty(event, "dataTransfer", { value: transfer });
        }
        element.dispatchEvent(event);
      }
    }, [...textPdf(1)]);
    let pdfId = null;
    await until(async () => {
      const found = (await api(page, "/api/files")).body.files.find((item) => item.name === "M2离线资料.pdf");
      pdfId = found?.id ?? null;
      return pdfId !== null;
    }, "PDF 上传完成");
    assert.ok(pdfId);
    await until(() => canvasHasInk(page), "笔记内 PDF canvas 未渲染出内容");
    const pdfCanvas = await page.locator(".pdf-view canvas").evaluate((c) => ({ w: c.width, h: c.height }));
    await page.keyboard.press("Control+k");
    const search = page.getByRole("dialog", { name: "搜索" });
    await search.waitFor({ timeout: 15000 });
    await search.getByLabel("搜索").fill(TEXT_WORD);
    let pdfHit = false;
    await until(async () => {
      const options = search.getByRole("option", { name: new RegExp(TEXT_WORD) });
      for (let index = 0; index < (await options.count()); index += 1) {
        const href = await options.nth(index).getAttribute("href");
        if (href && href.startsWith("#/files/")) {
          pdfHit = true;
        }
      }
      return pdfHit;
    }, "离线搜索命中 PDF 正文", 30000);
    await page.keyboard.press("Escape");

    // HTML 展台：登记并点击打开驾驶舱，相对 stamp.js 生效
    await page.locator('nav a[href="#/html"]').click();
    await page.getByRole("heading", { level: 1, name: "展台", exact: true }).waitFor({ timeout: 15000 });
    await stubDialog(app, cockpitFile);
    await page.getByRole("button", { name: "登记文件", exact: true }).click();
    const item = page.locator("[data-html-entry-list] > li").filter({ hasText: "考研驾驶舱" });
    await item.waitFor({ timeout: 15000 });
    const entryId = await item.getAttribute("data-entry-id");
    const authRes = await api(
      page,
      "/api/desktop/html-registry/entries/" + encodeURIComponent(entryId) + "/authorization",
      jsonInit("PATCH", { mode: "companion-assets", allowedFiles: [path.join(cockpitDir, "stamp.js")] }),
    );
    assert.equal(authRes.status, 200, authRes.text);
    await item.locator("button.html-stand-item").click();
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    await until(async () => {
      const frame = findLocalHtmlFrame(page, entryId);
      return frame !== null && (await frame.locator("#stamp").textContent()) === "STAMP_JS_LOADED";
    }, "离线下驾驶舱相对 stamp.js 未生效");

    const mainRequests = await app.evaluate(() => globalThis.__m2Requests);
    const mainExternal = mainRequests.filter((url) => /^https?:\/\//.test(url));
    const schemes = [...new Set(mainRequests.map((url) => url.split(":")[0]))].sort();
    t.diagnostic("硬验收 3：渲染进程被拦截的外部请求 " + blocked.length + " 个 " + JSON.stringify(blocked) + "；主进程网络栈看到的外部请求 " + mainExternal.length + " 个；主进程请求协议 " + JSON.stringify(schemes) + "，共 " + mainRequests.length + " 个");
    t.diagnostic("硬验收 3：抽屉 .katex " + drawerKatex + " 个，字体 " + katexFont + "；舱 1 .katex " + cabin1Katex + " 个；PDF 命中 " + pdfHit + "，canvas " + JSON.stringify(pdfCanvas));
    assert.deepEqual(blocked, [], "出现外部 http(s) 请求");
    assert.deepEqual(mainExternal, [], "主进程出现外部 http(s) 请求");
    assert.ok(mainRequests.some((url) => url.startsWith("workbench://")), "主进程应记录到本地 workbench:// 请求，证明记录器有效");
    assert.ok(drawerKatex >= 2 && cabin1Katex >= 1);
    await session.close();
  } finally {
    for (const s of sessions) {
      await s.close().catch(() => undefined);
    }
    await rm(tmp, { recursive: true, force: true });
  }
});

test("M2 硬验收 4：保存不阻塞、mirror 2 秒内更新且无 BOM、切目录零串写并回收旧 Python 进程", async (t) => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-m2-accept-mirror-"));
  const sessions = [];
  const tracker = createBridgeTracker();
  const ownBridgeProcs = tracker.ownBridgeProcs;
  const ownBridges = tracker.ownBridges;
  const rootBridgeProcs = (list) => {
    const pids = new Set(list.map((p) => p.pid));
    return list.filter((p) => !pids.has(p.ppid));
  };
  try {
    const fixture = await createKaoyanFixture(tmp);
    const userA = path.join(tmp, "user-a");
    const dirA = path.join(tmp, "data-a");
    const dirB = path.join(tmp, "data-b");
    await prepareUserData(userA, dirA);
    await mkdir(dirB, { recursive: true });
    await writeKaoyanConfig(dirA, fixture.profilePath);
    await writeKaoyanConfig(dirB, fixture.profilePath);
    const session = await launchDesktopSession({ userDataDir: userA });
    tracker.registerSession(session);
    sessions.push(session);
    let page = session.page;
    await waitForShell(page);
    await dismissFirstLaunchIfPresent(page);
    assert.equal((await api(page, "/api/kaoyan/status")).body.state, "ready");
    const bridgesA = ownBridgeProcs();
    const rootsA = rootBridgeProcs(bridgesA);
    assert.equal(rootsA.length, 1, "目录 A 应恰有一个根桥接进程：" + JSON.stringify(bridgesA));
    const pidsA = bridgesA.map((p) => p.pid);
    const pidA = rootsA[0].pid;

    // 复制到我的笔记（界面点击）
    await gotoHash(page, "#/skills");
    await page.locator('[data-ky-row="math-0"] .ky-row-button').click();
    const drawer = page.locator("[data-ky-drawer]");
    await drawer.waitFor({ timeout: 15000 });
    await drawer.locator("[data-ky-copy]").click();
    await drawer.locator("[data-ky-copy-done] a").waitFor({ timeout: 15000 });
    const copiedId = decodeURIComponent((await drawer.locator("[data-ky-copy-done] a").getAttribute("href")).replace("#/library/", ""));
    const copiedMd = path.join(dirA, "mirror", "pages", copiedId + ".md");
    await until(() => existsSync(copiedMd), "复制的笔记未在 2 秒内镜像", 2000);
    const copiedText = await readFile(copiedMd, "utf8");
    assertNoBom(await readFile(copiedMd), "复制笔记 mirror");
    assert.ok(copiedText.includes("极限题A"), copiedText);

    // 界面新建笔记，再通过保存接口写入块级公式并计时
    const noteId = await createNoteInUi(page, "M2 验收笔记", "验收正文 M2ACCEPT");
    const mdA = path.join(dirA, "mirror", "pages", noteId + ".md");
    // 先等上一轮镜像把新建笔记落盘，再静置超过防抖窗口，确保没有在途导出
    await until(async () => existsSync(mdA) && (await readFile(mdA, "utf8")).includes("验收正文 M2ACCEPT"), "新建笔记未镜像", 5000);
    await page.waitForTimeout(1000);
    assert.equal((await readFile(mdA, "utf8")).includes("\\int_0^1"), false, "保存前镜像不应已含新公式");
    const save = await timedApi(page, "/api/pages/" + noteId + "/blocks", jsonInit("PUT", {
      upserts: [{ id: "m2-accept-math", parentBlockId: null, sortKey: "a1", type: "mathBlock", props: {}, content: "\\int_0^1 x^2\\,dx", baseVersion: null }],
      deletes: [],
    }));
    const mirroredAtReturn = existsSync(mdA) && (await readFile(mdA, "utf8")).includes("\\int_0^1");
    assert.equal(mirroredAtReturn, false, "保存返回时镜像已含新公式，保存疑似等待了镜像写入");
    assert.equal(save.status, 200, save.text);
    await until(async () => (await readFile(mdA, "utf8")).includes("\\int_0^1"), "块级公式未在 2 秒内镜像", 2000);

    const host = await api(page, "/api/pages", jsonInit("POST", { title: "M2 验收数据库", icon: null, parentId: null }));
    assert.equal(host.status, 201, host.text);
    const database = await api(page, "/api/databases", jsonInit("POST", { pageId: host.body.id, placement: "page" }));
    assert.equal(database.status, 201, database.text);
    const dbId = database.body.id;
    const csvA = path.join(dirA, "mirror", "databases", dbId + ".csv");
    // 同样先等建库这一轮镜像落盘并静置，再新增行
    await until(async () => existsSync(csvA), "新建数据库未镜像", 5000);
    await page.waitForTimeout(1000);
    assert.equal((await readFile(csvA, "utf8")).includes("验收行甲"), false, "新增前镜像不应已含新行");
    const rowSave = await timedApi(page, "/api/databases/" + dbId + "/rows", jsonInit("POST", { title: "验收行甲" }));
    const dbMirroredAtReturn = existsSync(csvA) && (await readFile(csvA, "utf8")).includes("验收行甲");
    assert.equal(dbMirroredAtReturn, false, "新增行返回时镜像已含新行，写入疑似等待了镜像");
    assert.equal(rowSave.status, 201, rowSave.text);
    await until(async () => existsSync(csvA) && (await readFile(csvA, "utf8")).includes("验收行甲"), "数据库未在 2 秒内镜像", 2000);
    const rowId = JSON.parse(rowSave.text).id;
    const rowMdA = path.join(dirA, "mirror", "databases", dbId, "rows", rowId + ".md");
    await until(() => existsSync(rowMdA), "数据库行正文未镜像到 rows/", 2000);
    assertNoBom(await readFile(rowMdA), "数据库行正文 mirror");
    assertNoBom(await readFile(path.join(dirA, "mirror", "README.md")), "mirror README");
    const mirrorIndexPath = path.join(dirA, "mirror", "index.json");
    let mirrorIndex = null;
    let dbMirror = null;
    await until(async () => {
      if (!existsSync(mirrorIndexPath)) return false;
      const parsed = JSON.parse(await readFile(mirrorIndexPath, "utf8"));
      const entry = parsed.databases.find((item) => item.id === dbId);
      if (!entry || !entry.rows.some((r) => r.id === rowId && r.title === "验收行甲")) return false;
      mirrorIndex = parsed;
      dbMirror = entry;
      return true;
    }, "index.json 未在 2 秒内同步写入验收行甲", 2000);
    assert.ok(dbMirror && dbMirror.rows.some((r) => r.id === rowId && r.title === "验收行甲"), JSON.stringify(mirrorIndex));

    const manifestPathA = path.join(dirA, "mirror", ".workbench-manifest.json");
    const rowRel = "databases/" + dbId + "/rows/" + rowId + ".md";
    await until(async () => {
      if (!existsSync(manifestPathA)) return false;
      const manifest = JSON.parse(await readFile(manifestPathA, "utf8"));
      return Boolean(manifest.files && manifest.files[rowRel]);
    }, "mirror manifest 未提交验收行甲", 3000);

    const mdText = await readFile(mdA, "utf8");
    assertNoBom(await readFile(mdA), "笔记 mirror");
    assertNoBom(await readFile(csvA), "数据库 mirror");
    const lines = mdText.split("\n").map((line) => line.trim());
    const open = lines.indexOf("$$");
    assert.ok(open >= 0 && lines[open + 1] === "\\int_0^1 x^2\\,dx" && lines[open + 2] === "$$", "mathBlock 应为独立三行 $$：\n" + mdText);
    t.diagnostic("硬验收 4：保存块接口 " + save.ms.toFixed(1) + " ms，新增数据库行 " + rowSave.ms.toFixed(1) + " ms；保存返回时公式已镜像=" + mirroredAtReturn + "，新增行返回时已镜像=" + dbMirroredAtReturn);
    assert.ok(save.ms < 400, "保存接口耗时 " + save.ms + " ms，疑似等待镜像写入");
    assert.ok(rowSave.ms < 400, "数据库写入耗时 " + rowSave.ms + " ms，疑似等待镜像写入");

    // 切换到目录 B
    const beforeA = await treeSha256(path.join(dirA, "mirror"));
    await stubDialog(session.app, dirB);
    await gotoHash(page, "#/settings");
    await page.getByRole("heading", { level: 1, name: "设置", exact: true }).waitFor({ timeout: 15000 });
    const navigated = page.waitForEvent("framenavigated", { predicate: (frame) => frame === page.mainFrame(), timeout: 15000 });
    await page.getByText("管理目录和镜像", { exact: true }).click();
    await page.getByRole("button", { name: "更换目录", exact: true }).click();
    await navigated;
    await page.waitForLoadState("domcontentloaded");
    await waitForShell(page);
    page = session.page;
    await until(() => pidsA.every((pid) => !pidAlive(pid)), "切换目录后 A 的桥接进程仍在");
    assert.equal((await api(page, "/api/kaoyan/status")).body.state, "ready");
    const bridgesB = ownBridgeProcs();
    const rootsB = rootBridgeProcs(bridgesB);
    assert.equal(rootsB.length, 1, "目录 B 应恰有一个根桥接进程：" + JSON.stringify(bridgesB));
    assert.equal(pidsA.every((pid) => !pidAlive(pid)), true);
    assert.equal(pidsA.includes(rootsB[0].pid), false);

    const noteB = await createNoteInUi(page, "M2 乙目录笔记", "乙目录正文 M2BBB");
    const mdB = path.join(dirB, "mirror", "pages", noteB + ".md");
    await until(async () => existsSync(mdB) && (await readFile(mdB, "utf8")).includes("M2BBB"), "B 的 mirror 未写入", 2000);
    assertNoBom(await readFile(mdB), "B mirror");
    await page.waitForTimeout(1000);
    assert.deepEqual(await treeSha256(path.join(dirA, "mirror")), beforeA, "切换后 A 的 mirror 不应再变化");
    assert.equal(existsSync(path.join(dirB, "mirror", "pages", noteId + ".md")), false, "B 不应出现 A 的笔记");
    assert.equal(existsSync(path.join(dirB, "mirror", "pages", copiedId + ".md")), false, "B 不应出现 A 的复制笔记");
    t.diagnostic("硬验收 4：A 桥接进程 " + JSON.stringify(pidsA) + "（根 " + pidA + "）切换后已退出；B 根桥接进程 " + rootsB[0].pid);

    await session.close();
    await until(() => ownBridgeProcs().length === 0, "退出后仍有桥接进程");
  } finally {
    tracker.ownBridgeProcs();
    for (const s of sessions) {
      await s.close().catch(() => undefined);
    }
    for (const pid of ownBridges()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // gone
      }
    }
    await rm(tmp, { recursive: true, force: true });
    if (!shouldKeepTestArtifacts()) await rm(SHOTS, { recursive: true, force: true });
  }
});

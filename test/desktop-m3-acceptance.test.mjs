import { verifyFixture, boundBody } from "../scripts/kaoyan-test.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright";
import { launchBrowser } from "../scripts/browser.mjs";
import {
  collectProcessTree,
  launchDesktopSession,
  listProcesses,
  queryListeningPortsForPids,
  resolveKaoyanRepo,
  resolvePythonBin,
  stopProcessTree,
} from "../scripts/desktop-session.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";
import { packIsCurrent, readBuildInfo } from "../scripts/pack-info.mjs";
import { createPythonAuditWrapper, realTmpdir, runNpm } from "../scripts/test-helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixturesDir = path.join(root, "test", "fixtures", "html-stand");
const KAOYAN_REPO = resolveKaoyanRepo();
const PYTHON_BIN = resolvePythonBin();
const REAL_PYTHON_EXE = execFileSync(PYTHON_BIN, ["-B", "-c", "import sys; print(sys.executable)"], {
  encoding: "utf8",
  env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" },
}).trim();
const TEST_DATE = "2026-12-25";
const DASHBOARD_SCRIPTS = path.join(KAOYAN_REPO, "skills", "kaoyan-dashboard", "scripts");
const DASHBOARD_PY = path.join(DASHBOARD_SCRIPTS, "dashboard.py");
const PY_ENV = { PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" };
const ALL = ["math", "vocab", "reading", "writing", "politics", "major"];
const ACTIONS = ["vocab-grade", "vocab-upsert", "major-feedback", "reading-redo", "politics-upsert", "math-manifest", "weekly-build"];
const ALLOWLIST = {
  "vocab-grade": "skills/kaoyan-vocab/scripts/review.py",
  "vocab-upsert": "skills/kaoyan-vocab/scripts/review.py",
  "major-feedback": "skills/kaoyan-major-recite/scripts/review.py",
  "reading-redo": "skills/kaoyan-reading/scripts/stats.py",
  "politics-upsert": "skills/kaoyan-politics/scripts/politics.py",
  "math-manifest": "skills/kaoyan-math-review/scripts/local_store.py",
  "weekly-build": "skills/kaoyan-weekly-review/scripts/weekly_review.py",
};
const packRoot = path.join(root, "dist-pack");
const linuxDir = path.join(packRoot, "workbench-linux-x64");
const winDir = path.join(packRoot, "workbench-win32-x64");
const winZip = path.join(packRoot, "workbench-win32-x64-portable.zip");

// 基线在测试模块加载时采集，早于任何 Electron 启动、夹具准备或对 skills 脚本的调用。
const repoBaseline = await treeSha256(KAOYAN_REPO);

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

function postJson(body) {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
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

async function waitForShell(page) {
  await dismissFirstLaunchIfPresent(page);
  await page.locator("nav.side").waitFor({ timeout: 30000 });
}

async function prepareUserData(dir, dataDir) {
  await mkdir(dir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dir, "desktop-settings.json"), JSON.stringify({ dataDir }, null, 2) + "\n", "utf8");
}

async function gotoHash(page, hash) {
  await page.evaluate((value) => {
    window.location.hash = value;
  }, hash);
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

async function fileSha(file) {
  return createHash("sha256").update(await readFile(file)).digest("hex");
}

async function findPycache(dir) {
  const hits = [];
  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.name === "__pycache__" || entry.name.endsWith(".pyc")) hits.push(full);
      if (entry.isDirectory()) await walk(full);
    }
  }
  await walk(dir);
  return hits;
}

function processes(pattern) {
  return listProcesses(pattern);
}

async function seedWorkspace(ws, enabled) {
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
      DASHBOARD_SCRIPTS,
      ws,
      JSON.stringify(enabled),
    ],
    { env: { ...process.env, ...PY_ENV }, cwd: path.dirname(ws), encoding: "utf8" },
  );
  await rm(path.join(ws, "data", "vocab", ".grade-pending"), { recursive: true, force: true });
  return { workspace: ws, profilePath: path.join(ws, "profile.json") };
}

async function copySkills(dest) {
  await cp(KAOYAN_REPO, dest, { recursive: true });
  for (const hit of await findPycache(dest)) await rm(hit, { recursive: true, force: true });
  assert.deepEqual(await findPycache(dest), []);
  return dest;
}

async function configure(tmp, name, fixture, skillsRoot) {
  const user = path.join(tmp, name);
  await prepareUserData(user, user);
  await writeFile(path.join(user, "kaoyan-config.json"), JSON.stringify({ profilePath: fixture.profilePath, skillsRoot }, null, 2), "utf8");
  return user;
}

function cliInspect(profilePath) {
  return JSON.parse(
    execFileSync(PYTHON_BIN, ["-B", DASHBOARD_PY, "inspect", "--config", profilePath, "--now", TEST_DATE, "--format", "json"], {
      env: { ...process.env, ...PY_ENV },
      encoding: "utf8",
    }),
  );
}

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortDeep(value[k])]));
  }
  return value;
}

function mathManifest({ stable = "m3accept|第3题", before = null, title = "M3 验收新题" } = {}) {
  const manifest = {
    protocol: "kaoyan-math-write-manifest-v3",
    batch_id: "m3-accept-" + stable,
    operations: [
      {
        kind: "row",
        stable_key: stable,
        before,
        expected: {
          properties: {
            题目: title,
            题号: "3",
            题目标识: stable,
            卷种: "数学二",
            模块: "高等数学",
            章节: "极限",
            错误类型: "计算错误",
            掌握等级: "C｜被动理解",
            "date:首次复盘:start": "2026-12-25",
            "date:最近复盘:start": "2026-12-25",
            复盘次数: 1,
          },
          body: "### 作答记录｜2026-12-25\n验收测试",
        },
      },
    ],
  };
  manifest.manifest_hash = createHash("sha256").update(JSON.stringify(sortDeep(manifest))).digest("hex");
  return manifest;
}

const POLITICS_RECORD = {
  confirmed: true, batch_id: "m3-accept-pol-1", source_version: "2027", source: "自编习题集", source_chapter: "第一章",
  subject: "马原", qtype: "单选", mapped_unit: "导论", confirmed_concept: "实践观", performance: "单选误选",
  root_cause: "概念混淆", my_answer: "A", correct_answer: "C", lesson: "区分实践与认识", seen_date: "2026-12-25",
  attempt_type: "initial", question_no: 2, evidence_paths: "p.jpg",
};

const BODIES = {
  "vocab-grade": { records: [{ word: "obscure", result: "uncertain", session_id: "m3a-1", phase: "first", quiz_type: "meaning", answer: "", expected: "", error_type: "" }] },
  "vocab-upsert": { records: [{ word: "tentative", meaning: "试探性的", pos: "adj.", source: "2024-T4" }] },
  "major-feedback": { date: "2026-12-25", batch_id: "m3a-major-1", entries: [{ id: "Q1", rating: "模糊", complete: true, expected_version: 2, issue: "", raw: "" }] },
  "reading-redo": { exam: "en2", year: "2024", module: "新题型", unit: "新题型", variant: "多项对应", item: 41, status: "重做已对" },
  "politics-upsert": { records: [POLITICS_RECORD] },
  "weekly-build": { now: "2026-12-25" },
};

/**
 * Python 审计包装器：每次被 spawn 时把原始 argv、cwd 与三个环境变量写入 KAOYAN_ARGV_LOG；
 * 可选地用 sys.addaudithook 记录对 KAOYAN_DISABLED_DIR 的访问；然后转交真正的脚本。
 * 包装器自身也以 -B 运行，不产生 __pycache__。
 */
async function writeAuditWrapper(baseDir) {
  return createPythonAuditWrapper(baseDir, REAL_PYTHON_EXE, { audit: true });
}

function wrapperEnv(wrapped, extra = {}) {
  const env = {
    WORKBENCH_KAOYAN_PYTHON: wrapped.pythonBin,
    WORKBENCH_ALLOW_TEST_CLOCK: "1",
    WORKBENCH_TEST_DATE: TEST_DATE,
    ...PY_ENV,
    ...extra,
  };
  if (wrapped.siteDir !== null) {
    env.PYTHONPATH = process.env.PYTHONPATH
      ? `${wrapped.siteDir}${path.delimiter}${process.env.PYTHONPATH}`
      : wrapped.siteDir;
  }
  return env;
}

function samePath(a, b) {
  return process.platform === "win32"
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b);
}

async function readJsonl(file) {
  if (!existsSync(file)) return [];
  return (await readFile(file, "utf8")).split(/\r?\n/).filter((line) => line.trim() !== "").map((line) => JSON.parse(line));
}

/** 每次调用：argv 第一项必须是 -B，环境必须含 PYTHONDONTWRITEBYTECODE=1、PYTHONUTF8=1 与对应 KAOYAN_PROFILE。 */
function assertInvocationFlags(entry, profilePath) {
  assert.equal(entry.argv[0], "-B", "Python 调用缺少 -B：" + JSON.stringify(entry));
  assert.equal(entry.noB, "1", "缺少 PYTHONDONTWRITEBYTECODE=1：" + JSON.stringify(entry));
  assert.equal(entry.utf8, "1", "缺少 PYTHONUTF8=1：" + JSON.stringify(entry));
  assert.equal(entry.profile, profilePath, "KAOYAN_PROFILE 不等于配置的 profile：" + JSON.stringify(entry));
}

function scriptOf(entry) {
  return entry.argv[1];
}

async function modelOf(page) {
  const res = await api(page, "/api/kaoyan/model");
  assert.equal(res.status, 200, res.text);
  return res.body;
}

async function openSkillsTab(page, subject) {
  await gotoHash(page, "#/skills");
  await page.locator("[data-ky-tabs]").waitFor({ timeout: 15000 });
  await page.locator('[data-ky-tabs] [data-ky-subject="' + subject + '"]').click();
  await until(async () => (await page.locator('[data-ky-tabs] [aria-selected="true"]').getAttribute("data-ky-subject")) === subject, "切到 " + subject);
}

async function openRow(page, subject, id) {
  await openSkillsTab(page, subject);
  await page.locator('[data-ky-row="' + id + '"] .ky-row-button').click();
  const drawer = page.locator("[data-ky-drawer]");
  await drawer.waitFor({ timeout: 15000 });
  return drawer;
}

/** 写回后「今天」卡片与题库各科行数必须与 dashboard.py inspect 的 counts 对得上。 */
async function assertUiMatchesCli(page, profilePath, label) {
  const cli = cliInspect(profilePath);
  await gotoHash(page, "#/today");
  await page.locator("[data-ky-card]").first().waitFor({ timeout: 15000 });
  const model = await modelOf(page);
  for (const card of model.cards) {
    const text = await page.locator('[data-ky-card="' + card.subject + '"] .ky-headline .ky-num').innerText();
    assert.equal(text.trim(), String(card.headline), label + "：" + card.subject + " 卡片数字与 model 不一致");
  }
  await openSkillsTab(page, cli.enabled_subjects[0]);
  const rows = {};
  for (const subject of cli.enabled_subjects) {
    await page.locator('[data-ky-tabs] [data-ky-subject="' + subject + '"]').click();
    await until(async () => (await page.locator('[data-ky-tabs] [aria-selected="true"]').getAttribute("data-ky-subject")) === subject, "切换 tab " + subject);
    await until(async () => (await page.locator("[data-ky-row]").count()) === cli.counts[subject], label + "：" + subject + " 题库行数未与 CLI counts 对齐", 10000).catch(async (error) => {
      throw new Error(error.message + "，界面 " + (await page.locator("[data-ky-row]").count()) + "，CLI " + cli.counts[subject]);
    });
    rows[subject] = await page.locator("[data-ky-row]").count();
  }
  assert.deepEqual(rows, cli.counts, label + "：题库行数与 CLI counts 不一致");
  return cli;
}

function createSessionProcessTracker() {
  const launchedRootPids = new Set();
  const trackedBridgePids = new Set();
  const trackedElectronPids = new Set();
  const electronMarker = path.join(root, "node_modules", "electron").toLowerCase();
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
  const snapshot = () => {
    const tree = treePids();
    for (const p of listProcesses("kaoyan-bridge.py")) {
      if (tree.has(p.pid) || tree.has(p.ppid)) trackedBridgePids.add(p.pid);
    }
    for (const p of listProcesses(path.join(root, "node_modules", "electron"))) {
      if (tree.has(p.pid) || p.line.toLowerCase().includes(electronMarker) && tree.has(p.ppid)) {
        trackedElectronPids.add(p.pid);
      }
    }
    return tree;
  };
  const registerSession = (session) => {
    const pid = session?.app?.process()?.pid;
    if (Number.isInteger(pid)) {
      launchedRootPids.add(pid);
      trackedElectronPids.add(pid);
      snapshot();
    }
  };
  const ownBridges = () => {
    const tree = snapshot();
    return listProcesses("kaoyan-bridge.py").filter(
      (p) => tree.has(p.pid) || tree.has(p.ppid) || trackedBridgePids.has(p.pid),
    );
  };
  const ownElectron = () => {
    const tree = snapshot();
    return listProcesses(path.join(root, "node_modules", "electron")).filter(
      (p) => tree.has(p.pid) || trackedElectronPids.has(p.pid),
    );
  };
  return { registerSession, snapshot, ownBridges, ownElectron };
}

test("M3 硬验收 1：七类写回只经白名单原生 CLI、写后界面回读刷新、冲突拒绝且哈希不变、local-html 403、停用科目零访问", async (t) => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-m3-accept-write-"));
  const sessions = [];
  const tracker = createSessionProcessTracker();
  const ownBridges = tracker.ownBridges;
  const ownElectron = tracker.ownElectron;
  try {
    BODIES["math-manifest"] = { manifest: mathManifest() };
    const fixture = await seedWorkspace(path.join(tmp, "ws"), ALL);
    const skillsRoot = await copySkills(path.join(tmp, "kaoyan-skills-copy"));
    // 夹具与副本基线也在启动桌面前采集
    const fixtureBefore = await treeSha256(fixture.workspace);
    const argvLog = path.join(tmp, "argv.log");
    const wrapper = await writeAuditWrapper(tmp);
    const userA = await configure(tmp, "user-a", fixture, skillsRoot);
    const cliScripts = new Set(Object.values(ALLOWLIST).map((rel) => path.resolve(skillsRoot, rel)));
    const bridgeScript = path.join(root, "apps", "desktop", "dist", "kaoyan-bridge.py");

    let session = await launchDesktopSession({
      userDataDir: userA,
      env: wrapperEnv(wrapper, { KAOYAN_ARGV_LOG: argvLog }),
    });
    tracker.registerSession(session);
    sessions.push(session);
    const { app, page } = session;
    await waitForShell(page);
    assert.equal((await api(page, "/api/kaoyan/status")).body.state, "ready");
    await verifyFixture(page, fixture.workspace);

    // 浏览阶段不改夹具
    for (const subject of ALL) await openSkillsTab(page, subject);
    assert.deepEqual(await treeSha256(fixture.workspace), fixtureBefore, "只浏览不应改动夹具");

    // 1. vocab 与 major 经界面写回，界面显示回读后的新状态
    const ws = fixture.workspace;
    const vocabCsv = path.join(ws, "data", "vocab", "vocab.csv");
    const majorStore = path.join(ws, "data", "major", "recite-store.json");
    const vocabBefore = await fileSha(vocabCsv);
    const vocabModelBefore = (await modelOf(page)).tables.vocab.find((row) => row.id === "vocab-0");
    let hashBefore = (await modelOf(page)).input_hash;
    let drawer = await openRow(page, "vocab", "vocab-0");
    await drawer.locator('[data-ky-write-vocab="uncertain"]').click();
    await drawer.locator("[data-ky-write-done]").waitFor({ timeout: 30000 });
    const vocabModelAfter = (await modelOf(page)).tables.vocab.find((row) => row.id === "vocab-0");
    assert.ok(
      vocabModelAfter.status !== vocabModelBefore.status || vocabModelAfter.next_review !== vocabModelBefore.next_review,
      "vocab 写回后 status 或 next_review 应变化",
    );
    await until(async () => (await drawer.locator("[data-ky-meta]").innerText()).includes(vocabModelAfter.status), "抽屉状态未随回读 model 更新");
    assert.notEqual(await fileSha(vocabCsv), vocabBefore, "vocab.csv 哈希应变化");
    assert.notEqual((await modelOf(page)).input_hash, hashBefore, "vocab 写回后 input_hash 未变化");
    await drawer.getByRole("button", { name: "关闭", exact: true }).click();

    const majorBefore = await fileSha(majorStore);
    hashBefore = (await modelOf(page)).input_hash;
    drawer = await openRow(page, "major", "major-0");
    await drawer.locator('[data-ky-write-major="模糊"]').click();
    await drawer.locator("[data-ky-write-done]").waitFor({ timeout: 30000 });
    assert.notEqual(await fileSha(majorStore), majorBefore, "major store 应变化");
    assert.notEqual((await modelOf(page)).input_hash, hashBefore, "major 写回后 input_hash 未变化");
    const majorAfter = (await modelOf(page)).tables.major.find((row) => row.id === "major-0");
    await until(async () => (await page.locator('[data-ky-row="major-0"]').innerText()).includes(majorAfter.status), "major 列表状态未刷新");
    await drawer.getByRole("button", { name: "关闭", exact: true }).click();

    // 2. 其余四类经同一桌面接口写回，各自目标文件变化、回读 model 与 GET model 同形
    const targets = {
      "reading-redo": [path.join(ws, "data", "reading", "errors.csv")],
      "politics-upsert": [path.join(ws, "data", "politics", "data", "questions.csv")],
      "math-manifest": [path.join(ws, "data", "math", "记录快照.json")],
    };
    for (const action of ["reading-redo", "politics-upsert", "math-manifest", "weekly-build"]) {
      const beforeFiles = await treeSha256(ws);
      hashBefore = (await modelOf(page)).input_hash;
      const res = await api(page, "/api/kaoyan/actions/" + action, postJson(await boundBody(page, BODIES[action])));
      assert.equal(res.status, 200, action + " 写回应成功：" + res.text.slice(0, 600));
      assert.equal(res.body.ok, true);
      assert.equal(res.body.action, action);
      assert.equal(res.body.cli.exitCode, 0);
      assert.notEqual(res.body.model.input_hash, hashBefore, action + " 回读 input_hash 未变化");
      assert.deepEqual(res.body.model, await modelOf(page), action + " 回读模型与 GET model 不一致");
      const afterFiles = await treeSha256(ws);
      if (action === "weekly-build") {
        const added = Object.keys(afterFiles).filter((k) => k.replace(/\\/g, "/").startsWith("weekly-reviews/") && !(k in beforeFiles));
        assert.ok(added.some((k) => k.endsWith(".md")) && added.some((k) => k.includes("manifest-2026-12-25.json")), "weekly 未生成新文件：" + JSON.stringify(added));
      } else {
        for (const target of targets[action]) {
          const rel = path.relative(ws, target);
          assert.notEqual(afterFiles[rel], beforeFiles[rel], action + " 未改变 " + rel);
        }
      }
    }
    // 外部接口已更新台账，刷新基线后经抽屉再次写回。
    await page.reload();
    assert.ok(action2ReadingCheck(await modelOf(page)), "reading-redo 后 reading-0 状态应为 重做已对");
    await openSkillsTab(page, "reading");
    assert.notEqual((await page.locator('[data-ky-row="reading-0"] td').nth(1).innerText()).trim(), "重做仍错", "reading-0 初始状态不应已是目标值");
    drawer = await openRow(page, "reading", "reading-0");
    await drawer.locator('[data-ky-write-reading="重做仍错"]').click();
    await drawer.locator("[data-ky-write-done]").waitFor({ timeout: 30000 });
    assert.equal((await modelOf(page)).tables.reading.find((row) => row.id === "reading-0").status, "重做仍错");
    await until(async () => (await page.locator('[data-ky-row="reading-0"] td').nth(1).innerText()).trim() === "重做仍错", "reading 行状态未随回读写回刷新为 重做仍错");
    await drawer.getByRole("button", { name: "关闭", exact: true }).click();
    await assertUiMatchesCli(page, fixture.profilePath, "七类写回后");

    // 3. major 版本冲突经界面：alert 显示 CLI 原文，store 哈希不变
    drawer = await openRow(page, "major", "major-0");
    {
      const store = JSON.parse(await readFile(majorStore, "utf8"));
      store.questions.Q1.version += 1;
      await writeFile(majorStore, JSON.stringify(store), "utf8");
    }
    const majorConflictBefore = await fileSha(majorStore);
    await drawer.locator('[data-ky-write-major="忘记"]').click();
    const majorAlert = drawer.locator('[data-ky-write-error][role="alert"]');
    await majorAlert.waitFor({ timeout: 30000 });
    assert.match(await majorAlert.innerText(), /答案版本已变化/);
    assert.equal(await drawer.locator("[data-ky-write-done]").count(), 0, "冲突后不应出现成功状态");
    assert.equal(await fileSha(majorStore), majorConflictBefore, "冲突后 major store 不应变化");
    await drawer.getByRole("button", { name: "关闭", exact: true }).click();

    // 4. 其余冲突经接口：结构化错误码、CLI 原文、cli 字段、目标哈希不变
    const conflicts = ["VERSION_CONFLICT(ui)"];
    async function expectConflict(action, body, status, code, pattern, target) {
      const before = await treeSha256(target);
      const res = await api(page, "/api/kaoyan/actions/" + action, postJson(await boundBody(page, body)));
      assert.equal(res.status, status, action + " " + code + "：" + res.text);
      assert.equal(res.body.error.code, code, res.text);
      assert.match(res.body.error.message, pattern, res.text);
      assert.ok(res.body.cli && typeof res.body.cli.exitCode === "number" && res.body.cli.exitCode !== 0, code + " 响应缺少非 0 的 cli 字段：" + res.text);
      const raw = res.body.cli.stderr.trim() || res.body.cli.stdout.trim();
      assert.equal(res.body.error.message, raw, code + " 的 message 应为 CLI 原文");
      assert.deepEqual(await treeSha256(target), before, code + " 后目标文件发生变化");
      conflicts.push(code);
    }
    {
      const vocabDir = path.join(ws, "data", "vocab");
      await mkdir(path.join(vocabDir, ".grade-pending"));
      try {
        await expectConflict("vocab-grade", BODIES["vocab-grade"], 409, "LOCK_CONFLICT", /存在未完成或正在执行的评分/, vocabDir);
      } finally {
        await rm(path.join(vocabDir, ".grade-pending"), { recursive: true, force: true });
      }
    }
    await expectConflict(
      "reading-redo",
      { exam: "en1", year: "2020", module: "阅读", unit: "Text 1", item: 21, status: "重做已对" },
      409, "RECORD_COUNT", /目标记录数量应为 1/, path.join(ws, "data", "reading"),
    );
    {
      const dir = path.join(ws, "data", "politics");
      const before = await treeSha256(dir);
      const res = await api(page, "/api/kaoyan/actions/politics-upsert", postJson({ records: [{ ...POLITICS_RECORD, confirmed: false, question_no: 3 }] }));
      assert.equal(res.status, 400, res.text);
      assert.equal(res.body.error.code, "NOT_CONFIRMED");
      assert.match(res.body.error.message, /confirmed=true/);
      assert.deepEqual(await treeSha256(dir), before, "NOT_CONFIRMED 后政治目录发生变化");
      conflicts.push("NOT_CONFIRMED");
    }
    await expectConflict(
      "math-manifest",
      { manifest: mathManifest({ stable: "m3accept|第4题", before: { properties: { 题目: "旧基线" }, body: "旧" }, title: "M3 冲突题" }) },
      409, "MANIFEST_CONFLICT", /CONFLICT:/, path.join(ws, "data", "math"),
    );
    {
      const dir = path.join(ws, "data", "math");
      const lock = path.join(dir, ".store.lock");
      // 基线在测试自己写入锁文件之前采集（与 kaoyan-actions.test.mjs 一致），比较前再移除测试写入的锁
      const before = await treeSha256(dir);
      await writeFile(lock, JSON.stringify({ pid: process.pid, created: Math.round(Date.now()) / 1000 }) + "\n", "utf8");
      try {
        const res = await api(page, "/api/kaoyan/actions/math-manifest", postJson(await boundBody(page, BODIES["math-manifest"])));
        assert.equal(res.status, 409, res.text);
        assert.equal(res.body.error.code, "LOCK_CONFLICT", res.text);
        assert.match(res.body.error.message, /无法获取本地错题库写锁/);
        assert.ok(res.body.cli && res.body.cli.exitCode !== 0, "数学锁冲突响应缺少 cli 字段");
        assert.equal(res.body.error.message, res.body.cli.stderr.trim() || res.body.cli.stdout.trim());
        await rm(lock, { force: true });
        assert.deepEqual(await treeSha256(dir), before, "数学写锁冲突后数学目录发生变化");
        conflicts.push("LOCK_CONFLICT(math)");
      } finally {
        await rm(lock, { force: true });
      }
    }
    assert.deepEqual(conflicts, ["VERSION_CONFLICT(ui)", "LOCK_CONFLICT", "RECORD_COUNT", "NOT_CONFIRMED", "MANIFEST_CONFLICT", "LOCK_CONFLICT(math)"]);

    // 5. 舱 3 iframe 从 local-html:// 调七条写回接口 -> 403，夹具不变
    const fixtureAfterConflicts = await treeSha256(ws);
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
    const probe = await frame.evaluate(async (bodies) => {
      const out = {};
      for (const [action, body] of Object.entries(bodies)) {
        try {
          const res = await fetch("workbench://app/api/kaoyan/actions/" + action, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          out[action] = { status: res.status, text: await res.text() };
        } catch (err) {
          out[action] = { status: "FETCH_THREW", text: String(err) };
        }
      }
      return out;
    }, BODIES);
    for (const action of ACTIONS) {
      assert.ok(probe[action].status === 403 || probe[action].status === "FETCH_THREW", action + " 从 local-html 应为 403 或 FETCH_THREW，实际 " + JSON.stringify(probe[action]));
    }
    assert.deepEqual(await treeSha256(ws), fixtureAfterConflicts, "local-html 403 请求不应改动夹具");
    tracker.snapshot();
    await session.close();
    await until(async () => ownBridges().length === 0, "退出后仍有桥接进程");

    // 6. spawn 审计：全部调用带 -B 与三个环境变量；脚本只可能是只读桥或副本内 6 个白名单脚本
    const log = await readJsonl(argvLog);
    assert.ok(log.length > 0, "spawn 审计日志为空，包装器未被使用");
    const cliCalls = [];
    for (const entry of log) {
      assertInvocationFlags(entry, fixture.profilePath);
      const script = scriptOf(entry);
      if (samePath(script, bridgeScript)) continue;
      assert.ok([...cliScripts].some((allowed) => samePath(allowed, script)), "出现白名单之外的 Python 脚本调用：" + JSON.stringify(entry));
      const tempPrefixes = [realTmpdir(), os.tmpdir()].map((d) => path.join(d, "workbench-kaoyan-action-").toLowerCase());
      assert.ok(tempPrefixes.some((prefix) => entry.cwd.toLowerCase().startsWith(prefix)), "写回 CLI 的 cwd 应为 os.tmpdir() 下的独立临时目录：" + entry.cwd);
      cliCalls.push(path.relative(skillsRoot, script).split(path.sep).join("/"));
    }
    assert.ok(log.some((entry) => samePath(scriptOf(entry), bridgeScript)), "审计日志应记录只读桥调用");
    for (const action of ACTIONS) {
      assert.ok(cliCalls.includes(ALLOWLIST[action]), action + " 的白名单脚本未被审计到：" + JSON.stringify(cliCalls));
    }
    assert.deepEqual([...new Set(cliCalls)].sort(), [...new Set(Object.values(ALLOWLIST))].sort(), "写回 CLI 调用集合应恰为 6 个白名单脚本");
    t.diagnostic("硬验收 1：审计到 " + log.length + " 次 Python 调用，其中写回 CLI " + cliCalls.length + " 次，脚本集合 " + JSON.stringify([...new Set(cliCalls)].sort()) + "；冲突 " + JSON.stringify(conflicts));

    // 7. 停用科目：politics 停用时写回 403 SUBJECT_DISABLED，且停用目录零访问
    const off = await seedWorkspace(path.join(tmp, "ws-off"), ["math", "vocab", "reading", "writing", "major"]);
    const disabledDir = path.join(off.workspace, "data", "politics");
    const offSkills = await copySkills(path.join(tmp, "kaoyan-skills-copy-off"));
    const offBefore = await treeSha256(off.workspace);
    const auditLog = path.join(tmp, "audit.log");
    const offArgvLog = path.join(tmp, "argv-off.log");
    const userOff = await configure(tmp, "user-off", off, offSkills);
    session = await launchDesktopSession({
      userDataDir: userOff,
      env: wrapperEnv(wrapper, { KAOYAN_ARGV_LOG: offArgvLog, KAOYAN_AUDIT_LOG: auditLog, KAOYAN_DISABLED_DIR: disabledDir }),
    });
    tracker.registerSession(session);
    sessions.push(session);
    await waitForShell(session.page);
    assert.equal((await api(session.page, "/api/kaoyan/status")).body.state, "ready");
    await modelOf(session.page);
    const offLogStart = (await readJsonl(offArgvLog)).length;
    const disabled = await api(session.page, "/api/kaoyan/actions/politics-upsert", postJson({ records: [POLITICS_RECORD] }));
    assert.equal(disabled.status, 403, disabled.text);
    assert.equal(disabled.body.error.code, "SUBJECT_DISABLED", disabled.text);
    await modelOf(session.page);
    await gotoHash(session.page, "#/skills");
    await session.page.locator("[data-ky-tabs]").waitFor({ timeout: 15000 });
    const offCli = (await readJsonl(offArgvLog)).slice(offLogStart).filter((entry) => !samePath(scriptOf(entry), bridgeScript));
    assert.deepEqual(offCli, [], "停用科目写回不应启动任何写回 CLI");
    for (const entry of await readJsonl(offArgvLog)) assertInvocationFlags(entry, off.profilePath);
    const hits = existsSync(auditLog) ? (await readFile(auditLog, "utf8")).trim() : "";
    assert.equal(hits, "", "停用的 politics 目录被访问：\n" + hits);
    assert.deepEqual(await treeSha256(off.workspace), offBefore, "停用科目拒绝后夹具发生变化");
    tracker.snapshot();
    await session.close();
    await until(async () => ownBridges().length === 0, "退出后仍有桥接进程");

    // 阳性对照：同一包装器在启用 politics 的夹具上写回，钩子必须记录到访问
    const onArgvLog = path.join(tmp, "argv-on.log");
    const userOn = await configure(tmp, "user-on", fixture, skillsRoot);
    session = await launchDesktopSession({
      userDataDir: userOn,
      env: wrapperEnv(wrapper, { KAOYAN_ARGV_LOG: onArgvLog, KAOYAN_AUDIT_LOG: auditLog, KAOYAN_DISABLED_DIR: path.join(ws, "data", "politics") }),
    });
    tracker.registerSession(session);
    sessions.push(session);
    await waitForShell(session.page);
    await verifyFixture(session.page, fixture.workspace);
    const positive = await api(session.page, "/api/kaoyan/actions/politics-upsert", postJson(await boundBody(session.page, {
      records: [{ ...POLITICS_RECORD, question_no: 7, batch_id: "m3-accept-pol-2" }],
    })));
    assert.equal(positive.status, 200, positive.text.slice(0, 400));
    tracker.snapshot();
    await session.close();
    assert.ok((await readFile(auditLog, "utf8")).toLowerCase().includes(path.join(ws, "data", "politics").toLowerCase()), "阳性对照未触发 audit hook，钩子无效");

    // 8. 浏览器模式侧栏仍为 6 项，且没有技能题库写回入口
    const server = await startLocalWorker();
    const browser = await launchBrowser();
    try {
      const web = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await web.goto(server.origin + "/#/");
      await web.locator("nav.side").waitFor({ timeout: 15000 });
      const labels = await web.locator("nav a").evaluateAll((els) => els.map((el) => el.textContent?.trim() ?? ""));
      assert.deepEqual(labels, ["首页", "今天", "趋势", "薄弱点", "资料", "设置"]);
      assert.equal(await web.locator('nav a[href="#/skills"]').count(), 0);
      await web.goto(server.origin + "/#/skills");
      await until(async () => (await web.locator("[data-ky-write], [data-ky-politics-form], [data-ky-math-form]").count()) === 0, "浏览器模式不应出现写回控件");
    } finally {
      await browser.close();
      await server.stop();
    }

    await until(async () => ownBridges().length === 0, "退出后仍有桥接进程");
    await until(async () => ownElectron().length === 0, "退出后仍有 Electron 进程");
    assert.deepEqual(await findPycache(skillsRoot), [], "副本 skillsRoot 新增了 __pycache__");
    assert.deepEqual(await findPycache(offSkills), [], "停用副本 skillsRoot 新增了 __pycache__");
    assert.deepEqual(await treeSha256(KAOYAN_REPO), repoBaseline, "kaoyan-skills 发生变化");
  } finally {
    tracker.snapshot();
    for (const s of sessions) await s.close().catch(() => undefined);
    for (const p of [...ownBridges(), ...ownElectron()]) {
      try {
        process.kill(p.pid, "SIGKILL");
      } catch {
        // gone
      }
    }
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function action2ReadingCheck(model) {
  return model.tables.reading.some((row) => row.id === "reading-0" && row.status === "重做已对");
}

test("M3 硬验收 2：隔离副本上写回后 verify_repo.py --scope all 退出 0，原仓库 git status 为空且全树 SHA-256 不变", async (t) => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-m3-accept-verify-"));
  const sessions = [];
  try {
    const skillsCopy = await copySkills(path.join(tmp, "kaoyan-skills-copy"));
    const fixture = await seedWorkspace(path.join(tmp, "ws"), ALL);
    BODIES["math-manifest"] = { manifest: mathManifest({ stable: "m3verify|第3题" }) };
    const userV = await configure(tmp, "user-v", fixture, skillsCopy);
    const session = await launchDesktopSession({
      userDataDir: userV,
      env: { WORKBENCH_ALLOW_TEST_CLOCK: "1", WORKBENCH_TEST_DATE: TEST_DATE },
    });
    sessions.push(session);
    const { page } = session;
    await waitForShell(page);
    assert.equal((await api(page, "/api/kaoyan/status")).body.state, "ready");
    await verifyFixture(page, fixture.workspace);
    for (const action of ACTIONS) {
      const res = await api(page, "/api/kaoyan/actions/" + action, postJson(await boundBody(page, BODIES[action])));
      assert.equal(res.status, 200, action + " 写回应成功：" + res.text.slice(0, 600));
      assert.equal(res.body.cli.exitCode, 0);
    }
    await session.close();

    assert.equal(execFileSync("git", ["-C", KAOYAN_REPO, "status", "--short"], { encoding: "utf8" }).trim(), "", "原仓库 git status 应为空");
    assert.deepEqual(await findPycache(skillsCopy), [], "写回后副本出现 __pycache__");
    const verify = spawnSync(PYTHON_BIN, ["-B", path.join(skillsCopy, "scripts", "verify_repo.py"), "--scope", "all"], {
      cwd: tmp,
      env: { ...process.env, ...PY_ENV },
      encoding: "utf8",
      timeout: 600000,
    });
    const output = (verify.stdout ?? "") + (verify.stderr ?? "");
    assert.equal(verify.status, 0, "verify_repo.py --scope all 失败：\n" + output);
    assert.match(output, /STATIC CHECK PASSED/);
    assert.match(output, /TEST SUITE PASSED/);
    assert.ok(!output.includes("CLEANLINESS"), "verify 输出出现 CLEANLINESS 问题：\n" + output);
    assert.deepEqual(await findPycache(skillsCopy), [], "verify 后副本出现 __pycache__");
    t.diagnostic("硬验收 2：副本 verify_repo.py --scope all 退出码 " + verify.status + "；" + output.split(/\r?\n/).filter((l) => /PASSED/.test(l)).join(" | "));
    assert.deepEqual(await treeSha256(KAOYAN_REPO), repoBaseline, "kaoyan-skills 发生变化");
    assert.equal(execFileSync("git", ["-C", KAOYAN_REPO, "status", "--short"], { encoding: "utf8" }).trim(), "");
  } finally {
    for (const s of sessions) await s.close().catch(() => undefined);
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function walkFiles(dir, files = []) {
  for (const entry of readdirSyncSafe(dir)) {
    if (entry.dir) walkFiles(entry.full, files);
    else files.push(entry.full);
  }
  return files;
}

function readdirSyncSafe(dir) {
  return readdirSync(dir, { withFileTypes: true }).map((entry) => ({
    dir: entry.isDirectory(),
    full: path.join(dir, entry.name),
  }));
}

function ensureArtifacts(t) {
  if (process.platform === "win32") {
    if (!existsSync(path.join(winDir, "workbench.exe")) || !existsSync(winZip) || !packIsCurrent(winDir)) {
      t.diagnostic("win32-x64 打包产物缺失或不是当前提交，运行 npm run pack:win");
      runNpm(["run", "pack:win"], { cwd: root, stdio: "inherit" });
    }
    return;
  }
  if (!existsSync(path.join(linuxDir, "workbench")) || !packIsCurrent(linuxDir)) {
    t.diagnostic("Linux 打包产物缺失或不是当前提交，运行 npm run pack:linux");
    runNpm(["run", "pack:linux"], { cwd: root, stdio: "inherit" });
  }
}

function descendants(rootPid) {
  return collectProcessTree(rootPid);
}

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

async function launchPackaged(userDataDir) {
  const nativeDir = process.platform === "win32" ? winDir : linuxDir;
  const nativeBinary = process.platform === "win32" ? "workbench.exe" : "workbench";
  const launchArgs = process.platform === "win32"
    ? ["--user-data-dir=" + userDataDir]
    : ["--no-sandbox", "--user-data-dir=" + userDataDir];
  const app = await electron.launch({
    executablePath: path.join(nativeDir, nativeBinary),
    args: launchArgs,
    cwd: os.tmpdir(),
    env: cleanEnv(),
  });
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await waitForShell(page);
  return { app, page };
}

test("M3 硬验收 3：原生打包产物冷启动、真实笔记重启持久化、零业务 TCP 监听、win32-x64 结构与便携 zip 完整性", async (t) => {
  ensureArtifacts(t);
  const nativeDir = process.platform === "win32" ? winDir : linuxDir;
  const nativeBinary = process.platform === "win32" ? "workbench.exe" : "workbench";
  const nativeLabel = process.platform === "win32" ? "Windows" : "Linux";
  const binary = path.join(nativeDir, nativeBinary);
  assert.ok(existsSync(binary), `缺少 ${nativeLabel} 打包产物`);
  const userDataDir = await mkdtemp(path.join(realTmpdir(), "workbench-m3-accept-pack-"));
  let session = null;
  const sqlite = path.join(userDataDir, "workbench.sqlite");
  const NOTE_TITLE = "M3 验收笔记 M3ACCEPT";
  const NOTE_BODY = "M3ACCEPTNOTE 冷启动重启后仍在的正文";
  try {
    // 首次冷启动：干净用户目录，引导建库，界面新建真实笔记
    const started = Date.now();
    session = await launchPackaged(userDataDir);
    t.diagnostic(`${nativeLabel} 打包冷启动到侧栏出现：` + (Date.now() - started) + "ms");
    assert.equal(session.page.url(), "workbench://app/");
    assert.match(await session.page.title(), /学习工作台/);
    assert.ok(existsSync(sqlite), "临时用户目录应生成 workbench.sqlite");
    assert.deepEqual((await api(session.page, "/api/pages")).body.pages.filter((p) => p.title === NOTE_TITLE), [], "干净用户目录不应已有验收笔记");
    const noteId = await createNoteInUi(session.page, NOTE_TITLE, NOTE_BODY);
    const blocksBefore = await api(session.page, "/api/pages/" + noteId + "/blocks");
    assert.equal(blocksBefore.status, 200);
    assert.ok(blocksBefore.text.includes(NOTE_BODY));

    // 运行中零业务 TCP 监听。Playwright 以 --inspect=0 --remote-debugging-port=0 启动，会额外打开调试端口，
    // 所以另起一个不带调试参数的打包产物进程（与 desktop-pack.test.mjs 相同）检查监听端口。
    await session.app.close();
    session = null;
    const plainArgs = process.platform === "win32"
      ? ["--user-data-dir=" + userDataDir]
      : ["--no-sandbox", "--user-data-dir=" + userDataDir];
    const plain = spawn(binary, plainArgs, { cwd: os.tmpdir(), env: cleanEnv(), stdio: ["ignore", "ignore", "pipe"] });
    let plainErr = "";
    plain.stderr.setEncoding("utf8");
    plain.stderr.on("data", (chunk) => {
      plainErr += chunk;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      assert.equal(plain.exitCode, null, "打包产物提前退出：" + plainErr);
      const pids = descendants(plain.pid);
      const { listeningLines: listening } = queryListeningPortsForPids(pids);
      assert.ok(pids.length >= 2, "进程树应包含主进程与子进程");
      assert.deepEqual(listening, [], "检测到意外监听端口：" + listening.join("; "));
      t.diagnostic("无调试参数启动的打包产物进程树 " + pids.join(",") + "，监听端口 " + listening.length + " 个");
    } finally {
      await stopProcessTree(plain, () => descendants(plain.pid));
    }
    // 重启同一用户目录：笔记标题与正文完整读回
    session = await launchPackaged(userDataDir);
    const pages = (await api(session.page, "/api/pages")).body.pages;
    assert.ok(pages.some((p) => p.id === noteId && p.title === NOTE_TITLE), "重启后笔记标题仍在");
    const blocksAfter = await api(session.page, "/api/pages/" + noteId + "/blocks");
    assert.equal(blocksAfter.status, 200, blocksAfter.text);
    assert.deepEqual(blocksAfter.body, blocksBefore.body, "重启后笔记块内容应与写入时完全一致");
    await session.page.evaluate((id) => {
      window.location.hash = "#/library/" + encodeURIComponent(id);
    }, noteId);
    assert.equal(await session.page.getByLabel("页面标题").inputValue(), NOTE_TITLE);
    await until(async () => (await session.page.locator(".bn-editor").innerText()).includes(NOTE_BODY), "重启后编辑器显示笔记正文");
    await session.app.close();
    session = null;

    assert.ok(existsSync(sqlite), "用户目录 workbench.sqlite 应存在");
    assert.deepEqual(walkFiles(nativeDir).filter((file) => /\.sqlite/.test(file)), [], "安装目录不应出现 sqlite");
    assert.ok(!existsSync(path.join(nativeDir, "desktop-settings.json")), "安装目录不应出现 desktop-settings.json");
  } finally {
    if (session !== null) await session.app.close().catch(() => undefined);
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  // win32-x64 结构与便携 zip（Windows 上必需；Linux 上仅在产物已存在时核对）
  if (process.platform === "win32" || (existsSync(path.join(winDir, "workbench.exe")) && existsSync(winZip))) {
    const exe = path.join(winDir, "workbench.exe");
    assert.ok(existsSync(exe), "缺少 workbench.exe");
    assert.equal(readFileSync(exe).subarray(0, 2).toString("latin1"), "MZ");
    const appDir = path.join(winDir, "resources", "app");
    for (const rel of ["package.json", "dist/main.mjs", "dist/preload.cjs", "dist/kaoyan-bridge.py", "web/index.html", "migrations/0001_init.sql", "migrations/0017_review_item_created_at.sql"]) {
      assert.ok(existsSync(path.join(appDir, rel)), "resources/app 缺少 " + rel);
    }
    const migrations = (await readdir(path.join(appDir, "migrations"))).filter((name) => name.endsWith(".sql"));
    assert.equal(migrations.length, (await readdir(path.join(root, "worker", "migrations"))).filter((name) => name.endsWith(".sql")).length);
    assert.deepEqual((await readdir(appDir)).sort(), ["dist", "migrations", "package.json", "web"]);
    for (const file of walkFiles(winDir)) {
      const rel = path.relative(winDir, file);
      assert.ok(!rel.split(path.sep).includes("node_modules"), "不应打包 node_modules：" + rel);
      assert.ok(!/kaoyan-skills/i.test(rel), "不应打包 kaoyan-skills：" + rel);
      assert.ok(!/(^|[\\/])python[\d.]*(\.exe)?$/i.test(rel), "不应打包 Python：" + rel);
      assert.ok(!/\.(sqlite|sqlite3|db)$/i.test(rel), "安装目录不应含用户数据：" + rel);
    }
    for (const file of walkFiles(appDir)) {
      const text = readFileSync(file, "latin1");
      assert.ok(!/(?:^|["'`\s(=:,]|file:\/\/)\/workspace\//.test(text), path.relative(root, file) + " 含开发机路径 /workspace/");
      assert.ok(!text.includes(root), path.relative(root, file) + " 含仓库绝对路径");
    }

    // 便携 zip：testzip 完整性 + 条目
    assert.ok(existsSync(winZip), "缺少便携 zip");
    const zipInfo = JSON.parse(execFileSync(PYTHON_BIN, ["-B", "-c", "import json, sys, zipfile\nz = zipfile.ZipFile(sys.argv[1])\nprint(json.dumps({'bad': z.testzip(), 'names': z.namelist()}))", winZip], {
      encoding: "utf8",
      env: cleanEnv(PY_ENV),
    }));
    assert.equal(zipInfo.bad, null, "zipfile.testzip() 发现损坏条目：" + zipInfo.bad);
    const zipTop = "workbench-" + readBuildInfo(winDir).version + "-win32-x64/";
    for (const name of ["workbench.exe", "resources/app/package.json", "resources/app/dist/main.mjs", "resources/app/dist/kaoyan-bridge.py", "resources/app/web/index.html", "resources/app/migrations/0017_review_item_created_at.sql"]) {
      assert.ok(zipInfo.names.includes(zipTop + name), "zip 缺少 " + name);
    }
    assert.ok(!zipInfo.names.some((name) => /kaoyan-skills|node_modules|\.sqlite$/i.test(name)));
  }
  if (process.platform !== "win32") {
    t.diagnostic("WINDOWS_RUNTIME_NOT_EXECUTED：Windows 真机运行 workbench.exe 未在本 Linux 盒执行。");
    console.log("WINDOWS_RUNTIME_NOT_EXECUTED");
  }
  assert.deepEqual(await treeSha256(KAOYAN_REPO), repoBaseline, "kaoyan-skills 发生变化");
});

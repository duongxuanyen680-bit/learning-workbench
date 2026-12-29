import { verifyFixture, boundBody } from "../scripts/kaoyan-test.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { desktopProcessMarker, launchDesktopSession, listProcesses, resolveKaoyanRepo, resolvePythonBin } from "../scripts/desktop-session.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixturesDir = path.join(root, "test", "fixtures", "html-stand");
const KAOYAN_REPO = resolveKaoyanRepo();
const PYTHON_BIN = resolvePythonBin();
const PY_ENV = { PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" };
const ACTIONS = ["vocab-grade", "vocab-upsert", "major-feedback", "reading-redo", "politics-upsert", "math-manifest", "weekly-build"];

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
  await page.locator("nav.side").waitFor({ timeout: 15000 });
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

async function seedWorkspace(ws) {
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
        "d['enabled_subjects'] = ['math', 'vocab', 'reading', 'writing', 'politics', 'major']",
        "p.write_text(json.dumps(d, ensure_ascii=False, indent=2) + '\\n', encoding='utf-8')",
        "s = ws / 'data' / 'major' / 'recite-store.json'",
        "m = json.loads(s.read_text(encoding='utf-8'))",
        "m.setdefault('batches', {})",
        "s.write_text(json.dumps(m, ensure_ascii=False), encoding='utf-8')",
      ].join("\n"),
      path.join(KAOYAN_REPO, "skills", "kaoyan-dashboard", "scripts"),
      ws,
    ],
    { env: { ...process.env, ...PY_ENV }, cwd: path.dirname(ws), encoding: "utf8" },
  );
  await rm(path.join(ws, "data", "vocab", ".grade-pending"), { recursive: true, force: true });
  return { workspace: ws, profilePath: path.join(ws, "profile.json") };
}

function processes(pattern) {
  return listProcesses(pattern);
}

async function prepareUserData(dir, dataDir) {
  await mkdir(dir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dir, "desktop-settings.json"), JSON.stringify({ dataDir }, null, 2) + "\n", "utf8");
}

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortDeep(value[k])]));
  }
  return value;
}

function mathManifest() {
  const stable = "m3desktop|第3题";
  const manifest = {
    protocol: "kaoyan-math-write-manifest-v3",
    batch_id: "m3-desktop-1",
    operations: [
      {
        kind: "row",
        stable_key: stable,
        before: null,
        expected: {
          properties: {
            题目: "M3 桌面新题",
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
          body: "### 作答记录｜2026-12-25\n桌面测试",
        },
      },
    ],
  };
  manifest.manifest_hash = createHash("sha256").update(JSON.stringify(sortDeep(manifest))).digest("hex");
  return manifest;
}

const BODIES = {
  "vocab-grade": { records: [{ word: "obscure", result: "uncertain", session_id: "ui-d1", phase: "first", quiz_type: "meaning", answer: "", expected: "", error_type: "" }] },
  "vocab-upsert": { records: [{ word: "tentative", meaning: "试探性的", pos: "adj.", source: "2024-T4" }] },
  "major-feedback": { date: "2026-12-25", batch_id: "ui-major-d1", entries: [{ id: "Q1", rating: "模糊", complete: true, expected_version: 2, issue: "", raw: "" }] },
  "reading-redo": { exam: "en2", year: "2024", module: "新题型", unit: "新题型", variant: "多项对应", item: 41, status: "重做已对" },
  "politics-upsert": {
    records: [{
      confirmed: true, batch_id: "m3-pol-d1", source_version: "2027", source: "自编习题集", source_chapter: "第一章",
      subject: "马原", qtype: "单选", mapped_unit: "导论", confirmed_concept: "实践观", performance: "单选误选",
      root_cause: "概念混淆", my_answer: "A", correct_answer: "C", lesson: "区分实践与认识", seen_date: "2026-12-25",
      attempt_type: "initial", question_no: 2, evidence_paths: "p.jpg",
    }],
  },
  "weekly-build": { now: "2026-12-25" },
};

test("桌面端舱 2 写回：主框七条 actions 可达、未配置 400 UNCONFIGURED、local-html 七条均 403、真实写回后回读", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "workbench-kaoyan-actions-e2e-"));
  const sessions = [];
  const repoBefore = await treeSha256(KAOYAN_REPO);
  const baselineBridges = new Set(processes("kaoyan-bridge.py").map((p) => p.pid));
  const baselineElectron = new Set(processes(desktopProcessMarker).map((p) => p.pid));
  const ownBridges = () => processes("kaoyan-bridge.py").filter((p) => !baselineBridges.has(p.pid));
  const ownElectron = () => processes(desktopProcessMarker).filter((p) => !baselineElectron.has(p.pid));
  try {
    BODIES["math-manifest"] = { manifest: mathManifest() };
    const fixture = await seedWorkspace(path.join(tmp, "ws"));
    const skillsRoot = path.join(tmp, "kaoyan-skills-copy");
    await cp(KAOYAN_REPO, skillsRoot, { recursive: true });
    for (const hit of await findPycache(skillsRoot)) await rm(hit, { recursive: true, force: true });
    assert.deepEqual(await findPycache(skillsRoot), []);

    // 1. 未配置：七条 actions 在合法 Origin 下到达处理器并返回 400 UNCONFIGURED
    const userU = path.join(tmp, "user-unconfigured");
    await prepareUserData(userU, userU);
    let session = await launchDesktopSession({ userDataDir: userU });
    sessions.push(session);
    await waitForShell(session.page);
    for (const action of ACTIONS) {
      const res = await api(session.page, "/api/kaoyan/actions/" + action, postJson(BODIES[action]));
      assert.equal(res.status, 400, action + " 未配置应 400：" + res.text);
      assert.equal(res.body.error.code, "UNCONFIGURED", action + "：" + res.text);
    }
    assert.equal((await api(session.page, "/api/kaoyan/actions/weekly-build", { method: "GET" })).status, 405);
    await session.close();

    // 2. 已配置：主框真实写回七类，并核对 local-html 403
    const userA = path.join(tmp, "user-a");
    await prepareUserData(userA, userA);
    await writeFile(
      path.join(userA, "kaoyan-config.json"),
      JSON.stringify({ profilePath: fixture.profilePath, skillsRoot }, null, 2),
      "utf8",
    );
    session = await launchDesktopSession({ userDataDir: userA });
    sessions.push(session);
    const { app, page } = session;
    await waitForShell(page);
    assert.equal((await api(page, "/api/kaoyan/status")).body.state, "ready");

    await verifyFixture(page, fixture.workspace);
    for (const action of ACTIONS) {
      const before = (await api(page, "/api/kaoyan/model")).body.input_hash;
      const res = await api(page, "/api/kaoyan/actions/" + action, postJson(await boundBody(page, BODIES[action])));
      assert.equal(res.status, 200, action + " 桌面写回应成功：" + res.text.slice(0, 600));
      assert.equal(res.body.ok, true);
      assert.equal(res.body.action, action);
      assert.equal(res.body.cli.exitCode, 0);
      assert.notEqual(res.body.model.input_hash, before, action + " 回读 input_hash 未变化");
    }
    const conflict = await api(page, "/api/kaoyan/actions/major-feedback", postJson(await boundBody(page, {
      date: "2026-12-25", batch_id: "ui-major-d2", entries: [{ id: "Q1", rating: "忘记", complete: true, expected_version: 99 }],
    })));
    assert.equal(conflict.status, 409, conflict.text);
    assert.equal(conflict.body.error.code, "VERSION_CONFLICT");
    assert.match(conflict.body.error.message, /答案版本已变化/);
    const fixtureAfterWrites = await treeSha256(fixture.workspace);

    // 3. 舱 3 iframe 从 local-html:// 对七条 actions 分别 fetch -> 403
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
      assert.equal(probe[action].text.includes("input_hash"), false);
    }
    assert.deepEqual(await treeSha256(fixture.workspace), fixtureAfterWrites, "local-html 403 请求不应改动夹具");

    // 4. 主框随后 status 仍可用
    const status = await api(page, "/api/kaoyan/status");
    assert.equal(status.status, 200);
    assert.equal(status.body.state, "ready", status.text);

    await session.close();
    await until(async () => ownBridges().length === 0, "退出后仍有桥接进程");
    await until(async () => ownElectron().length === 0, "退出后仍有 Electron 进程");
    assert.deepEqual(await findPycache(skillsRoot), [], "副本 skillsRoot 新增了 __pycache__");
    assert.deepEqual(await treeSha256(KAOYAN_REPO), repoBefore, "kaoyan-skills 发生变化");
  } finally {
    for (const s of sessions) {
      await s.close().catch(() => undefined);
    }
    for (const p of [...ownBridges(), ...ownElectron()]) {
      try {
        process.kill(p.pid, "SIGKILL");
      } catch {
        // gone
      }
    }
    await rm(tmp, { recursive: true, force: true });
  }
});

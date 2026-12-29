import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { resolveKaoyanRepo, resolvePythonBin } from "../scripts/desktop-session.mjs";
import { createPythonAuditWrapper, realTmpdir } from "../scripts/test-helpers.mjs";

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

const { KaoyanConfigStore } = await import(pathToFileURL(path.join(root, "apps", "desktop", "src", "kaoyan-config.ts")).href);
const { KaoyanBridge } = await import(pathToFileURL(path.join(root, "apps", "desktop", "src", "kaoyan-bridge.ts")).href);
const { buildCliArgv } = await import(pathToFileURL(path.join(root, "apps", "desktop", "src", "kaoyan-actions.ts")).href);
const { KaoyanService, createKaoyanApiHandler } = await import(
  pathToFileURL(path.join(root, "apps", "desktop", "src", "kaoyan-api.ts")).href
);

const ACTIONS = ["vocab-grade", "vocab-upsert", "major-feedback", "reading-redo", "politics-upsert", "math-manifest", "weekly-build"];

async function treeSha256(dir) {
  const out = {};
  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).replace(/\\/g, "/");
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

/** 种子工作区：politics 默认停用；种子 major store 缺 batches 字段，这里补成 CLI 认识的空表；成功路径前由调用方移除 vocab/.grade-pending。 */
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
      path.join(KAOYAN_REPO, "skills", "kaoyan-dashboard", "scripts"),
      ws,
      JSON.stringify(enabled),
    ],
    { env: { ...process.env, ...PY_ENV }, cwd: path.dirname(ws), encoding: "utf8" },
  );
  return { workspace: ws, profilePath: path.join(ws, "profile.json") };
}

async function makeService(dataDir, profilePath, skillsRoot, bridgeOptions = {}) {
  await mkdir(dataDir, { recursive: true });
  if (profilePath !== null) {
    await writeFile(path.join(dataDir, "kaoyan-config.json"), JSON.stringify({ profilePath, skillsRoot }), "utf8");
  }
  const config = new KaoyanConfigStore();
  const service = new KaoyanService({ config, createBridge: () => new KaoyanBridge({ scriptPath: BRIDGE_PY, ...bridgeOptions }) });
  await service.reload(dataDir);
  return service;
}

async function post(handler, action, body, method = "POST") {
  const response = await handler(
    new Request("workbench://app/api/kaoyan/actions/" + action, {
      method,
      headers: { "content-type": "application/json" },
      body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
    }),
  );
  return { status: response.status, body: await response.json() };
}

async function postBound(api, action, body, method) {
  if (typeof body === "object") body = { ...body, operation: operation(await getModel(api)) };
  return post(api, action, body, method);
}

async function getModel(handler) {
  const response = await handler(new Request("workbench://app/api/kaoyan/model"));
  return response.json();
}

function mathManifest({ before, mastery }) {
  const stable = "m3test|第3题";
  const manifest = {
    protocol: "kaoyan-math-write-manifest-v3",
    batch_id: "m3-math-1",
    operations: [
      {
        kind: "row",
        stable_key: stable,
        before,
        expected: {
          properties: {
            题目: "M3 新题",
            题号: "3",
            题目标识: stable,
            卷种: "数学二",
            模块: "高等数学",
            章节: "极限",
            错误类型: "计算错误",
            掌握等级: mastery,
            "date:首次复盘:start": "2026-12-25",
            "date:最近复盘:start": "2026-12-25",
            复盘次数: 1,
          },
          body: "### 作答记录｜2026-12-25\n测试",
        },
      },
    ],
  };
  manifest.manifest_hash = createHash("sha256")
    .update(JSON.stringify(sortDeep(manifest)))
    .digest("hex");
  return manifest;
}

/** 与 Python json.dumps(sort_keys=True, separators=(',', ':'), ensure_ascii=False) 对齐：递归按键排序后紧凑序列化。 */
function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, sortDeep(value[k])]),
    );
  }
  return value;
}

const POLITICS_RECORD = {
  confirmed: true,
  batch_id: "m3-pol-1",
  source_version: "2027",
  source: "自编习题集",
  source_chapter: "第一章",
  subject: "马原",
  qtype: "单选",
  mapped_unit: "导论",
  confirmed_concept: "实践观",
  performance: "单选误选",
  root_cause: "概念混淆",
  my_answer: "A",
  correct_answer: "C",
  lesson: "区分实践与认识",
  seen_date: "2026-12-25",
  attempt_type: "initial",
  question_no: 2,
  evidence_paths: "p.jpg",
};

test("weekly-build：未显式启用测试时钟时 WORKBENCH_TEST_DATE 不会添加 --now", () => {
  const previousDate = process.env.WORKBENCH_TEST_DATE;
  const previousAllow = process.env.WORKBENCH_ALLOW_TEST_CLOCK;
  const context = { inputPath: "", profilePath: "profile.json", weeklyOutputDir: "weekly-reviews" };
  const weeklyArgs = (body) => buildCliArgv("weekly-build", body, "weekly_review.py", context).argv;
  try {
    process.env.WORKBENCH_TEST_DATE = "2000-01-01";
    delete process.env.WORKBENCH_ALLOW_TEST_CLOCK;
    assert.equal(weeklyArgs({}).includes("--now"), false);
    process.env.WORKBENCH_ALLOW_TEST_CLOCK = "0";
    assert.equal(weeklyArgs({}).includes("--now"), false);
    assert.deepEqual(weeklyArgs({ now: "2026-12-25" }).slice(-2), ["--now", "2026-12-25"]);
  } finally {
    if (previousDate === undefined) delete process.env.WORKBENCH_TEST_DATE;
    else process.env.WORKBENCH_TEST_DATE = previousDate;
    if (previousAllow === undefined) delete process.env.WORKBENCH_ALLOW_TEST_CLOCK;
    else process.env.WORKBENCH_ALLOW_TEST_CLOCK = previousAllow;
  }
});

test("舱 2 受控写回：七类成功、五类冲突拒绝且哈希不变、停用科目零访问、-B 与零 __pycache__", async () => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-kaoyan-actions-"));
  const services = [];
  const repoBefore = await treeSha256(KAOYAN_REPO);
  const savedEnv = {};
  for (const key of [
    "KAOYAN_ARGV_LOG", "KAOYAN_AUDIT_LOG", "KAOYAN_DISABLED_DIR", "PYTHONPATH",
    "WORKBENCH_TEST_DATE", "WORKBENCH_ALLOW_TEST_CLOCK",
  ]) {
    savedEnv[key] = process.env[key];
  }
  const applySiteDir = (siteDir) => {
    if (siteDir !== null) {
      process.env.PYTHONPATH = savedEnv.PYTHONPATH ? `${siteDir}${path.delimiter}${savedEnv.PYTHONPATH}` : siteDir;
    } else if (savedEnv.PYTHONPATH === undefined) {
      delete process.env.PYTHONPATH;
    } else {
      process.env.PYTHONPATH = savedEnv.PYTHONPATH;
    }
  };
  try {
    // skillsRoot 指向 kaoyan-skills 的临时副本，并删掉副本里已有的 __pycache__
    const skillsRoot = path.join(tmp, "kaoyan-skills-copy");
    await cp(KAOYAN_REPO, skillsRoot, { recursive: true });
    for (const hit of await findPycache(skillsRoot)) await rm(hit, { recursive: true, force: true });
    assert.deepEqual(await findPycache(skillsRoot), []);

    const argvLog = path.join(tmp, "argv.log");
    process.env.KAOYAN_ARGV_LOG = argvLog;
    const logWrapper = await createPythonAuditWrapper(tmp, REAL_PYTHON_EXE, { audit: false });
    applySiteDir(logWrapper.siteDir);

    // ---------- 成功路径（politics 启用的夹具） ----------
    const all = await seedWorkspace(path.join(tmp, "ws-all"), ["math", "vocab", "reading", "writing", "politics", "major"]);
    await rm(path.join(all.workspace, "data", "vocab", ".grade-pending"), { recursive: true, force: true });
    process.env.WORKBENCH_ALLOW_TEST_CLOCK = "1";
    process.env.WORKBENCH_TEST_DATE = "2026-12-26";
    const svc = await makeService(path.join(tmp, "data-all"), all.profilePath, skillsRoot, { pythonBin: logWrapper.pythonBin });
    services.push(svc);
    await enableWrites(svc, all.workspace, path.join(tmp, "all-backup"));
    const api = createKaoyanApiHandler(svc);
    const ws = all.workspace;
    const targets = {
      "vocab-grade": [path.join(ws, "data", "vocab", "vocab.csv"), path.join(ws, "data", "vocab", "review_log.csv")],
      "vocab-upsert": [path.join(ws, "data", "vocab", "vocab.csv")],
      "major-feedback": [path.join(ws, "data", "major", "recite-store.json")],
      "reading-redo": [path.join(ws, "data", "reading", "errors.csv")],
      "politics-upsert": [path.join(ws, "data", "politics", "data", "questions.csv")],
      "math-manifest": [path.join(ws, "data", "math", "记录快照.json")],
      "weekly-build": [path.join(ws, "weekly-reviews")],
    };
    const bodies = {
      "vocab-grade": { records: [{ word: "obscure", result: "uncertain", session_id: "ui-1", phase: "first", quiz_type: "meaning", answer: "", expected: "", error_type: "" }] },
      "vocab-upsert": { records: [{ word: "tentative", meaning: "试探性的", pos: "adj.", source: "2024-T4" }] },
      "major-feedback": { date: "2026-12-25", batch_id: "ui-major-1", entries: [{ id: "Q1", rating: "模糊", complete: true, expected_version: 2, issue: "", raw: "" }] },
      "reading-redo": { exam: "en2", year: "2024", module: "新题型", unit: "新题型", variant: "多项对应", item: 41, status: "重做已对" },
      "politics-upsert": { records: [POLITICS_RECORD] },
      "math-manifest": { manifest: mathManifest({ before: null, mastery: "C｜被动理解" }) },
      "weekly-build": { now: "2026-12-25" },
    };
    const succeeded = [];
    for (const action of ACTIONS) {
      const beforeFiles = await treeSha256(ws);
      const hashBefore = (await getModel(api)).input_hash;
      const res = await postBound(api, action, bodies[action]);
      assert.equal(res.status, 200, action + " 应成功：" + JSON.stringify(res.body).slice(0, 600));
      assert.equal(res.body.ok, true);
      assert.equal(res.body.action, action);
      assert.equal(res.body.cli.exitCode, 0);
      const afterFiles = await treeSha256(ws);
      for (const target of targets[action]) {
        const rel = path.relative(ws, target).replace(/\\/g, "/");
        if (action === "weekly-build") {
          const added = Object.keys(afterFiles).filter((k) => k.startsWith("weekly-reviews/") && !(k in beforeFiles));
          assert.ok(added.some((k) => k.endsWith(".md")) && added.some((k) => k.endsWith("manifest-2026-12-25.json")), "weekly 未生成新文件：" + JSON.stringify(added));
        } else {
          assert.notEqual(afterFiles[rel], beforeFiles[rel], action + " 未改变 " + rel);
        }
      }
      assert.equal(typeof res.body.model.input_hash, "string");
      assert.notEqual(res.body.model.input_hash, hashBefore, action + " 回读 input_hash 未变化");
      assert.deepEqual(res.body.model, await getModel(api), action + " 回读模型与 GET model 不一致");
      assert.equal(res.body.outcome, "written");
      const duplicate = await postBound(api, action, bodies[action]);
      assert.equal(duplicate.body.outcome, "already_processed", action + " 不得误报新增：" + JSON.stringify(duplicate.body.error));
      assert.deepEqual(await treeSha256(ws), afterFiles, action + " 重复提交改变了台账");
      succeeded.push(action);
    }
    assert.deepEqual(succeeded, ACTIONS);
    // weekly 输出落在 profile 的 weekly_output_dir，而不是临时 cwd
    const weeklyFiles = await readdir(path.join(ws, "weekly-reviews"));
    assert.ok(weeklyFiles.includes("weekly-review-2026-12-25.md"), JSON.stringify(weeklyFiles));
    const weeklyDefault = await postBound(api, "weekly-build", {});
    assert.equal(weeklyDefault.status, 200, JSON.stringify(weeklyDefault.body).slice(0, 600));
    assert.ok((await readdir(path.join(ws, "weekly-reviews"))).includes("manifest-2026-12-26.json"));

    // 每次 Python 调用 argv 含 -B，环境含 PYTHONDONTWRITEBYTECODE=1 / PYTHONUTF8=1 / KAOYAN_PROFILE
    const calls = readFileSync(argvLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(calls.length >= ACTIONS.length, "argv 日志条数不足");
    for (const call of calls) {
      assert.equal(call.argv[0], "-B", "argv 第一项不是 -B：" + JSON.stringify(call.argv));
      assert.equal(call.noB, "1");
      assert.equal(call.utf8, "1");
      assert.equal(call.profile, all.profilePath);
    }
    const cliScripts = calls
      .map((c) => path.relative(skillsRoot, c.argv[1]).replace(/\\/g, "/"))
      .filter((p) => !p.endsWith("kaoyan-bridge.py"));
    assert.deepEqual(
      [...new Set(cliScripts)].sort(),
      [
        "skills/kaoyan-major-recite/scripts/review.py",
        "skills/kaoyan-math-review/scripts/local_store.py",
        "skills/kaoyan-politics/scripts/politics.py",
        "skills/kaoyan-reading/scripts/stats.py",
        "skills/kaoyan-vocab/scripts/review.py",
        "skills/kaoyan-weekly-review/scripts/weekly_review.py",
      ],
    );

    // 方法与请求体边界
    assert.equal((await postBound(api, "vocab-grade", {}, "GET")).status, 405);
    assert.equal((await postBound(api, "no-such-action", {})).status, 404);
    const badJson = await postBound(api, "vocab-grade", "{not json");
    assert.equal(badJson.status, 400);
    assert.equal(badJson.body.error.code, "BAD_REQUEST");
    const missing = await postBound(api, "major-feedback", { batch_id: "x" });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error.code, "BAD_REQUEST");
    // reading-redo：module / unit / item 缺失或为空 -> 400 BAD_REQUEST，且不启动 CLI
    const readingFull = bodies["reading-redo"];
    const readingBefore = await treeSha256(path.join(ws, "data", "reading"));
    for (const key of ["module", "unit", "item"]) {
      const partial = { ...readingFull };
      delete partial[key];
      const res = await postBound(api, "reading-redo", partial);
      assert.equal(res.status, 400, "reading-redo 缺 " + key + "：" + JSON.stringify(res.body));
      assert.equal(res.body.error.code, "BAD_REQUEST");
    }
    const emptyUnit = await postBound(api, "reading-redo", { ...readingFull, unit: "" });
    assert.equal(emptyUnit.status, 400);
    assert.equal(emptyUnit.body.error.code, "BAD_REQUEST");
    assert.deepEqual(await treeSha256(path.join(ws, "data", "reading")), readingBefore);

    // ---------- 冲突路径 ----------
    const conflicts = [];
    // 1. major 版本冲突
    {
      const store = path.join(ws, "data", "major", "recite-store.json");
      const before = await fileSha(store);
      const res = await postBound(api, "major-feedback", { date: "2026-12-25", batch_id: "ui-major-conflict", entries: [{ id: "Q1", rating: "模糊", complete: true, expected_version: 99, issue: "", raw: "" }] });
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(res.body.error.code, "VERSION_CONFLICT");
      assert.match(res.body.error.message, /答案版本已变化/);
      assert.equal(await fileSha(store), before);
      conflicts.push("VERSION_CONFLICT");
    }
    // 2. vocab .grade-pending 锁冲突
    {
      const files = [path.join(ws, "data", "vocab", "vocab.csv"), path.join(ws, "data", "vocab", "review_log.csv")];
      const before = await Promise.all(files.map(fileSha));
      await mkdir(path.join(ws, "data", "vocab", ".grade-pending"));
      const res = await postBound(api, "vocab-grade", bodies["vocab-grade"]);
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(res.body.error.code, "LOCK_CONFLICT");
      assert.match(res.body.error.message, /存在未完成或正在执行的评分/);
      assert.deepEqual(await Promise.all(files.map(fileSha)), before);
      await rm(path.join(ws, "data", "vocab", ".grade-pending"), { recursive: true, force: true });
      conflicts.push("LOCK_CONFLICT");
    }
    // 3. reading 目标记录数不是 1
    {
      const errors = path.join(ws, "data", "reading", "errors.csv");
      const before = await fileSha(errors);
      const res = await postBound(api, "reading-redo", { exam: "en1", year: "2020", module: "阅读", unit: "Text 1", item: 21, status: "重做已对" });
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(res.body.error.code, "RECORD_COUNT");
      assert.match(res.body.error.message, /目标记录数量应为 1/);
      assert.equal(await fileSha(errors), before);
      conflicts.push("RECORD_COUNT");
    }
    // 4. politics 未确认
    {
      const dir = path.join(ws, "data", "politics");
      const before = await treeSha256(dir);
      const res = await postBound(api, "politics-upsert", { records: [{ ...POLITICS_RECORD, confirmed: false, question_no: 3 }] });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal(res.body.error.code, "NOT_CONFIRMED");
      assert.match(res.body.error.message, /confirmed=true/);
      assert.deepEqual(await treeSha256(dir), before);
      conflicts.push("NOT_CONFIRMED");
    }
    // 5. math manifest 基线冲突 -> 409；manifest_hash 不匹配 -> CLI 拒绝，均不改文件
    {
      const dir = path.join(ws, "data", "math");
      const before = await treeSha256(dir);
      const conflict = mathManifest({ before: { properties: { 题目: "旧基线" }, body: "旧" }, mastery: "B｜主动复述" });
      const res = await postBound(api, "math-manifest", { manifest: conflict });
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.equal(res.body.error.code, "MANIFEST_CONFLICT");
      assert.match(res.body.error.message, /CONFLICT:/);
      assert.deepEqual(await treeSha256(dir), before);
      const bad = mathManifest({ before: null, mastery: "C｜被动理解" });
      bad.manifest_hash = "0".repeat(64);
      const res2 = await postBound(api, "math-manifest", { manifest: bad });
      assert.ok(res2.status === 409 || res2.status === 400, JSON.stringify(res2.body));
      assert.match(res2.body.error.message, /manifest_hash 校验失败/);
      assert.deepEqual(await treeSha256(dir), before);
      conflicts.push("MANIFEST_CONFLICT");
    }
    assert.equal(conflicts.length, 5);

    // 数学写锁被占用：local_store.py 等待 3 秒后以「无法获取本地错题库写锁」退出 -> 409 LOCK_CONFLICT
    {
      const dir = path.join(ws, "data", "math");
      const lock = path.join(dir, ".store.lock");
      const before = await treeSha256(dir);
      // 锁内容为存活 PID 的 JSON（与 local_store.py 写入格式一致），否则会被当作陈旧锁回收
      await writeFile(lock, JSON.stringify({ pid: process.pid, created: Math.round(Date.now()) / 1000 }) + "\n", "utf8");
      try {
        const res = await postBound(api, "math-manifest", bodies["math-manifest"]);
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.equal(res.body.error.code, "LOCK_CONFLICT");
        assert.match(res.body.error.message, /无法获取本地错题库写锁/);
        assert.ok(res.body.cli && typeof res.body.cli.exitCode === "number", "错误响应缺少 cli 字段");
        assert.notEqual(res.body.cli.exitCode, 0);
        await rm(lock, { force: true });
        assert.deepEqual(await treeSha256(dir), before, "数学写锁冲突后数学目录发生变化");
      } finally {
        await rm(lock, { force: true });
      }
    }

    // ---------- 停用科目零访问 ----------
    const off = await seedWorkspace(path.join(tmp, "ws-off"), ["math", "vocab", "reading", "writing", "major"]);
    const disabledDir = path.join(off.workspace, "data", "politics");
    const auditLog = path.join(tmp, "audit.log");
    process.env.KAOYAN_AUDIT_LOG = auditLog;
    process.env.KAOYAN_DISABLED_DIR = disabledDir;
    const auditWrapper = await createPythonAuditWrapper(tmp, REAL_PYTHON_EXE, { audit: true });
    applySiteDir(auditWrapper.siteDir);
    const offSvc = await makeService(path.join(tmp, "data-off"), off.profilePath, skillsRoot, { pythonBin: auditWrapper.pythonBin });
    services.push(offSvc);
    const offApi = createKaoyanApiHandler(offSvc);
    const offBefore = await treeSha256(off.workspace);
    const disabled = await post(offApi, "politics-upsert", { records: [POLITICS_RECORD] });
    assert.equal(disabled.status, 403, JSON.stringify(disabled.body));
    assert.equal(disabled.body.error.code, "SUBJECT_DISABLED");
    // 只读请求也跑一遍，确认桥接同样不访问
    await getModel(offApi);
    const hits = existsSync(auditLog) ? readFileSync(auditLog, "utf8") : "";
    assert.equal(hits, "", "停用的 politics 目录被访问：\n" + hits);
    assert.deepEqual(await treeSha256(off.workspace), offBefore, "停用科目拒绝后夹具发生变化");
    // 阳性对照：同一包装器在启用 politics 的夹具上写回，audit hook 必须记录到访问
    const onSvc = await makeService(path.join(tmp, "data-on"), all.profilePath, skillsRoot, { pythonBin: auditWrapper.pythonBin });
    services.push(onSvc);
    process.env.KAOYAN_DISABLED_DIR = path.join(ws, "data", "politics");
    await enableWrites(onSvc, all.workspace, path.join(tmp, "on-backup"));
    const positive = await postBound(createKaoyanApiHandler(onSvc), "politics-upsert", { records: [{ ...POLITICS_RECORD, question_no: 5, confirmed_concept: "实践观二" }] });
    assert.equal(positive.status, 200, JSON.stringify(positive.body).slice(0, 400));
    assert.ok(readFileSync(auditLog, "utf8").toLowerCase().includes(path.join(ws, "data", "politics").toLowerCase()), "阳性对照未触发 audit hook，钩子无效");

    // 未配置 -> 400 UNCONFIGURED
    const unSvc = await makeService(path.join(tmp, "data-unconfigured"), null, skillsRoot);
    services.push(unSvc);
    for (const action of ACTIONS) {
      const res = await post(createKaoyanApiHandler(unSvc), action, bodies[action]);
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "UNCONFIGURED");
    }
    // Python 缺失 -> 400 PYTHON_MISSING
    const noPy = await makeService(path.join(tmp, "data-nopy"), off.profilePath, skillsRoot, { pythonBin: path.join(tmp, "no-such-python") });
    services.push(noPy);
    const noPyRes = await post(createKaoyanApiHandler(noPy), "vocab-grade", bodies["vocab-grade"]);
    // 停用科目之外的动作才会走到解释器；vocab 已启用
    assert.equal(noPyRes.status, 400, JSON.stringify(noPyRes.body));
    assert.equal(noPyRes.body.error.code, "PYTHON_MISSING");

    for (const s of services) await s.close();
    assert.deepEqual(await findPycache(skillsRoot), [], "副本 skillsRoot 新增了 __pycache__");
    assert.deepEqual(await findPycache(tmp), [], "临时目录新增了 __pycache__");
    assert.deepEqual(await treeSha256(KAOYAN_REPO), repoBefore, "kaoyan-skills 发生变化");
    const leftovers = (await readdir(realTmpdir())).filter((n) => n.startsWith("workbench-kaoyan-action-"));
    assert.deepEqual(leftovers, [], "临时输入目录未清理");
  } finally {
    for (const s of services) await s.close().catch(() => undefined);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(tmp, { recursive: true, force: true });
  }
});

test("P0-1：受控写回共用 resolvePythonLaunch（坏自定义路径返 400 PYTHON_MISSING 且不回落 PATH）", async () => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-kaoyan-action-p01-"));
  const services = [];
  try {
    const ws = path.join(tmp, "ws");
    const seeded = await seedWorkspace(ws, ["math", "vocab", "reading", "writing", "politics", "major"]);
    let badPy;
    if (process.platform === "win32") {
      badPy = process.execPath;
    } else {
      badPy = path.join(tmp, "bad-python");
      await writeFile(badPy, "#!/bin/sh\nexit 9009\n", "utf8");
      await chmod(badPy, 0o755);
    }

    const dataDir = path.join(tmp, "data");
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      path.join(dataDir, "kaoyan-config.json"),
      JSON.stringify({ profilePath: seeded.profilePath, skillsRoot: KAOYAN_REPO, pythonPath: badPy }),
      "utf8",
    );
    const config = new KaoyanConfigStore();
    const service = new KaoyanService({ config, createBridge: () => new KaoyanBridge({ scriptPath: BRIDGE_PY }) });
    services.push(service);
    await service.reload(dataDir);
    const api = createKaoyanApiHandler(service);

    const res = await post(api, "reading-redo", {
      exam: "en1",
      year: "2024",
      module: "阅读",
      unit: "Text1",
      item: 1,
      status: "重做已对",
    });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(res.body.error.code, "PYTHON_MISSING");
    assert.ok(res.body.error.message.toLowerCase().includes(badPy.toLowerCase()), res.body.error.message);
  } finally {
    for (const s of services) await s.close().catch(() => undefined);
    await rm(tmp, { recursive: true, force: true });
  }
});

function operation(model, requestId = crypto.randomUUID()) {
  return { workspaceId: model.binding.id, requestId, asOf: model.as_of, inputHash: model.input_hash };
}

async function enableWrites(service, workspace, backup) {
  const model = (await service.model("model")).body;
  assert.equal(model.binding.writable, false);
  await cp(workspace, backup, { recursive: true });
  const result = await service.verifyBackup(model.binding.id, path.join(backup, "profile.json"));
  assert.equal(result.status, 200, JSON.stringify(result.body).slice(0, 500));
}

const grade = { records: [{ word: "obscure", result: "uncertain", session_id: "wo07", phase: "first" }] };

test("07：宿主指向 B，绑定 A 后读取、写回、重复点击、重启和切换均隔离", async (t) => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "wo07-"));
  const a = await seedWorkspace(path.join(tmp, "A"), ["vocab"]);
  const b = await seedWorkspace(path.join(tmp, "B"), ["vocab"]);
  for (const ws of [a, b]) await rm(path.join(ws.workspace, "data/vocab/.grade-pending"), { recursive: true });
  const bVocab = path.join(b.workspace, "data/vocab");
  await writeFile(path.join(bVocab, "vocab.csv"), (await readFile(path.join(bVocab, "vocab.csv"), "utf8")).replace("obscure", "other"));
  const beforeB = await treeSha256(b.workspace);
  const dir = path.join(tmp, "desktop");
  const svc = await makeService(dir, a.profilePath, KAOYAN_REPO);
  const api = createKaoyanApiHandler(svc);
  const env = { KAOYAN_VOCAB_DATA_DIR: bVocab, KAOYAN_PROFILE: b.profilePath, WRITING_DATA_DIR: bVocab };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  t.after(async () => { await svc.close(); await rm(tmp, { recursive: true, force: true }); });

  const model = await getModel(api);
  assert.equal(model.tables.vocab[0].title, "obscure");
  assert.equal((await post(api, "vocab-grade", { ...grade, operation: operation(model) })).body.error.code, "READ_ONLY");
  assert.notEqual((await svc.verifyBackup(model.binding.id, a.profilePath)).status, 200);
  const damaged = path.join(tmp, "damaged");
  await cp(a.workspace, damaged, { recursive: true });
  await writeFile(path.join(damaged, "data/vocab/review_log.csv"), "");
  assert.notEqual((await svc.verifyBackup(model.binding.id, path.join(damaged, "profile.json"))).status, 200);
  assert.equal((await getModel(api)).binding.writable, false);
  await enableWrites(svc, a.workspace, path.join(tmp, "backup"));
  assert.equal((await post(api, "vocab-grade", grade)).body.error.code, "STALE_WORKSPACE");
  const request = { ...grade, operation: operation(await getModel(api)) };
  const [first, second] = await Promise.all([post(api, "vocab-grade", request), post(api, "vocab-grade", request)]);
  assert.equal(first.body.outcome, "written", JSON.stringify(first.body.error));
  assert.equal(second.body.outcome, "already_processed");
  assert.equal((await post(api, "vocab-grade", { ...grade, operation: operation(await getModel(api)) })).body.outcome, "already_processed");
  const log = path.join(a.workspace, "data/vocab/review_log.csv");
  assert.equal((await readFile(log, "utf8")).split("wo07").length, 2);
  const old = await getModel(api);
  assert.equal((await post(api, "vocab-grade", { ...grade, operation: { ...operation(old), asOf: "2000-01-01" } })).body.error.code, "DATE_CHANGED");
  await svc.close();
  await svc.reload(dir);
  assert.equal((await getModel(api)).input_hash, old.input_hash);
  await svc.saveConfig({ profilePath: b.profilePath, skillsRoot: KAOYAN_REPO });
  assert.equal((await post(api, "vocab-grade", request)).body.error.code, "STALE_WORKSPACE");
  assert.deepEqual(await treeSha256(b.workspace), beforeB);
});

test("07：正式命令落盘后超时，关闭进程树、重启只对账不重复提交", async (t) => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "wo07-timeout-"));
  const a = await seedWorkspace(path.join(tmp, "A"), ["vocab"]);
  await rm(path.join(a.workspace, "data/vocab/.grade-pending"), { recursive: true });
  const skillsRoot = path.join(tmp, "skills-copy");
  await cp(KAOYAN_REPO, skillsRoot, { recursive: true });
  const script = path.join(skillsRoot, "skills/kaoyan-vocab/scripts/review.py");
  const cli = await readFile(script, "utf8");
  const marker = path.join(tmp, "child-alive");
  await writeFile(script, cli.replace("    raise SystemExit(main())", [
    "    import subprocess",
    "    code = main()",
    "    subprocess.Popen([sys.executable, '-B', '-c', \"import sys,time,pathlib;time.sleep(2);pathlib.Path(sys.argv[1]).touch()\", " + JSON.stringify(marker) + "])",
    "    time.sleep(60)",
  ].join("\n")));
  const dir = path.join(tmp, "desktop");
  await mkdir(dir);
  await writeFile(path.join(dir, "kaoyan-config.json"), JSON.stringify({ profilePath: a.profilePath, skillsRoot }));
  const svc = new KaoyanService({
    config: new KaoyanConfigStore(), createBridge: () => new KaoyanBridge({ scriptPath: BRIDGE_PY }), cliTimeoutMs: 1500,
  });
  t.after(async () => { await svc.close(); await rm(tmp, { recursive: true, force: true }); });
  await svc.reload(dir);
  await enableWrites(svc, a.workspace, path.join(tmp, "backup"));
  const api = createKaoyanApiHandler(svc);
  const op = operation(await getModel(api));
  const response = await post(api, "vocab-grade", { ...grade, operation: op });
  assert.equal(response.body.error.code, "UNCERTAIN");
  assert.equal(response.body.cli.timedOut, true);
  assert.equal(response.body.requestId, op.requestId);
  assert.equal(response.body.ok, undefined);
  await svc.close();
  await svc.reload(dir);
  const current = await getModel(api);
  assert.equal(current.binding.pending, op.requestId);
  assert.equal((await postBound(api, "vocab-grade", grade)).body.error.code, "UNCERTAIN");
  assert.equal((await svc.reconcile(current.binding.id, op.requestId)).body.outcome, "already_processed");
  const logs = await readFile(path.join(a.workspace, "data/vocab/review_log.csv"), "utf8");
  assert.equal(logs.split("wo07").length, 2);
  assert.equal((await getModel(api)).binding.pending, undefined);
  await new Promise((done) => setTimeout(done, 2100));
  assert.equal(existsSync(marker), false, "超时子进程仍在执行");
});

test("07：写回和换库排队，A 的结果只来自 A，旧请求不能进入 B", async (t) => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "wo07-switch-"));
  const a = await seedWorkspace(path.join(tmp, "A"), ["reading"]);
  const b = await seedWorkspace(path.join(tmp, "B"), ["reading"]);
  const beforeB = await treeSha256(b.workspace);
  const svc = await makeService(path.join(tmp, "desktop"), a.profilePath, KAOYAN_REPO);
  t.after(async () => { await svc.close(); await rm(tmp, { recursive: true, force: true }); });
  const api = createKaoyanApiHandler(svc);
  const errors = path.join(a.workspace, "data/reading/errors.csv");
  const [header, ...rows] = (await readFile(errors, "utf8")).trimEnd().split(/\r?\n/);
  await enableWrites(svc, a.workspace, path.join(tmp, "backup"));
  const old = await getModel(api);
  const target = { exam: "en2", year: "2024", module: "新题型", unit: "新题型", variant: "多项对应", item: 41, status: "重做已对" };
  await writeFile(errors, [header, ...rows.reverse()].join("\n") + "\n");
  const stale = await post(api, "reading-redo", { ...target, operation: operation(old) });
  assert.equal(stale.body.error.code, "VERSION_CONFLICT");
  const request = { ...target, operation: operation(await getModel(api)) };
  const write = svc.action("reading-redo", request);
  const save = svc.saveConfig({ profilePath: b.profilePath, skillsRoot: KAOYAN_REPO });
  const late = svc.action("reading-redo", request);
  const result = await write;
  assert.equal(result.body.outcome, "written");
  assert.equal(result.body.model.binding.id, old.binding.id);
  assert.equal(result.body.model.tables.reading.find((r) => String(r.item_no) === "41").status, "重做已对");
  assert.equal((await save).ok, true);
  assert.equal((await late).body.error.code, "STALE_WORKSPACE");
  assert.deepEqual(await treeSha256(b.workspace), beforeB);
});

test("07：外置科目只用已核验的路径，空成功和无关变更均不能冒充写入", async (t) => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "wo07-external-"));
  const a = await seedWorkspace(path.join(tmp, "A"), ["vocab"]);
  await rm(path.join(a.workspace, "data/vocab/.grade-pending"), { recursive: true });
  const external = path.join(tmp, "external");
  await cp(path.join(a.workspace, "data/vocab"), external, { recursive: true });
  const backup = path.join(tmp, "backup");
  await cp(a.workspace, backup, { recursive: true });
  const profile = JSON.parse(await readFile(a.profilePath, "utf8"));
  profile.paths.vocab_dir = external;
  await writeFile(a.profilePath, JSON.stringify(profile));
  const skillsRoot = path.join(tmp, "skills-copy");
  await cp(KAOYAN_REPO, skillsRoot, { recursive: true });
  const script = path.join(skillsRoot, "skills/kaoyan-vocab/scripts/review.py");
  await writeFile(script, (await readFile(script, "utf8")).replace("    raise SystemExit(main())", [
    "    unrelated = Path(os.environ['KAOYAN_VOCAB_DATA_DIR']) / 'vocab.csv'",
    "    unrelated.write_bytes(unrelated.read_bytes().replace(b'yield', b'other'))",
    "    print('obscure: first uncertain; ok')",
  ].join("\n")));
  const svc = await makeService(path.join(tmp, "desktop"), a.profilePath, skillsRoot);
  t.after(async () => { await svc.close(); await rm(tmp, { recursive: true, force: true }); });
  const api = createKaoyanApiHandler(svc);
  const current = await getModel(api);
  assert.equal(current.binding.paths.vocab, external);
  const restored = path.join(backup, "profile.json");
  assert.equal((await svc.verifyBackup(current.binding.id, restored)).status, 200);
  const response = await postBound(api, "vocab-grade", grade);
  assert.equal(response.body.cli.exitCode, 0);
  assert.equal(response.body.error.code, "UNCERTAIN");
  const next = await getModel(api);
  assert.notEqual(next.input_hash, current.input_hash);
  assert.equal(next.binding.writable, false);
  assert.equal((await svc.reconcile(next.binding.id, next.binding.pending)).body.error.code, "UNCERTAIN");
  assert.equal(await fileSha(path.join(a.workspace, "data/vocab/vocab.csv")), await fileSha(path.join(backup, "data/vocab/vocab.csv")));
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { resolveKaoyanRepo, resolvePythonBin } from "../scripts/desktop-session.mjs";
import { realTmpdir } from "../scripts/test-helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KAOYAN_REPO = resolveKaoyanRepo();
const PYTHON_BIN = resolvePythonBin();
const REAL_PYTHON_EXE = execFileSync(PYTHON_BIN, ["-B", "-c", "import sys; print(sys.executable)"], {
  encoding: "utf8",
  env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" },
}).trim();
const DASHBOARD_PY = path.join(KAOYAN_REPO, "skills", "kaoyan-dashboard", "scripts", "dashboard.py");
const BRIDGE_PY = path.join(root, "apps", "desktop", "src", "kaoyan-bridge.py");
const PY_ENV = { PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" };

register(pathToFileURL(path.join(root, "scripts", "load-ts.mjs")));

const { KaoyanConfigStore } = await import(pathToFileURL(path.join(root, "apps", "desktop", "src", "kaoyan-config.ts")).href);
const { KaoyanBridge } = await import(pathToFileURL(path.join(root, "apps", "desktop", "src", "kaoyan-bridge.ts")).href);
const { KaoyanService, createKaoyanApiHandler } = await import(
  pathToFileURL(path.join(root, "apps", "desktop", "src", "kaoyan-api.ts")).href
);
const { resolvePythonLaunch, invalidatePythonLaunchCache } = await import(
  pathToFileURL(path.join(root, "apps", "desktop", "src", "kaoyan-actions.ts")).href
);

/** 在临时目录生成只读夹具：复用 kaoyan-dashboard 自带的种子数据，禁用 politics，并在其目录放哨兵文件。 */
export async function createKaoyanFixture(baseDir) {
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
  return { workspace: ws, profilePath: path.join(ws, "profile.json"), disabledDir: path.join(ws, "data", "politics") };
}

export async function treeSha256(dir) {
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

export function cliInspect(profilePath, now) {
  const args = ["-B", DASHBOARD_PY, "inspect", "--config", profilePath, "--format", "json"];
  if (now) args.push("--now", now);
  const stdout = execFileSync(PYTHON_BIN, args, {
    env: { ...process.env, ...PY_ENV },
    encoding: "utf8",
  });
  return JSON.parse(stdout);
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function call(handler, pathname, method = "GET") {
  const response = await handler(new Request("workbench://app" + pathname, { method }));
  return { status: response.status, body: await response.json() };
}

async function makeService(dataDir, bridgeOptions = {}) {
  const config = new KaoyanConfigStore();
  const service = new KaoyanService({ config, createBridge: () => new KaoyanBridge({ scriptPath: BRIDGE_PY, ...bridgeOptions }) });
  await service.reload(dataDir);
  return service;
}

test("KaoyanBridge：未显式启用测试时钟时忽略 WORKBENCH_TEST_DATE", async () => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-kaoyan-clock-"));
  const previousDate = process.env.WORKBENCH_TEST_DATE;
  const previousAllow = process.env.WORKBENCH_ALLOW_TEST_CLOCK;
  const bridge = new KaoyanBridge({ scriptPath: BRIDGE_PY });
  try {
    const { profilePath } = await createKaoyanFixture(tmp);
    process.env.WORKBENCH_TEST_DATE = "2000-01-01";
    delete process.env.WORKBENCH_ALLOW_TEST_CLOCK;
    const result = await bridge.request("inspect", { profilePath, skillsRoot: KAOYAN_REPO });
    assert.equal(result.state, "ok", JSON.stringify(result));
    assert.match(result.inspect.as_of, /^\d{4}-\d{2}-\d{2}$/);
    assert.notEqual(result.inspect.as_of, "2000-01-01");
  } finally {
    if (previousDate === undefined) delete process.env.WORKBENCH_TEST_DATE;
    else process.env.WORKBENCH_TEST_DATE = previousDate;
    if (previousAllow === undefined) delete process.env.WORKBENCH_ALLOW_TEST_CLOCK;
    else process.env.WORKBENCH_ALLOW_TEST_CLOCK = previousAllow;
    await bridge.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test("舱 2 桥接：inspect 逐项一致、禁用科目零访问、降级、崩溃恢复与只读校验", async () => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-kaoyan-unit-"));
  const services = [];
  const previousDate = process.env.WORKBENCH_TEST_DATE;
  const previousAllow = process.env.WORKBENCH_ALLOW_TEST_CLOCK;
  const testDate = "2026-12-25";
  try {
    process.env.WORKBENCH_ALLOW_TEST_CLOCK = "1";
    process.env.WORKBENCH_TEST_DATE = testDate;
    const fixture = await createKaoyanFixture(tmp);
    const before = { fixture: await treeSha256(fixture.workspace), repo: await treeSha256(KAOYAN_REPO) };
    const expected = cliInspect(fixture.profilePath, testDate);
    assert.deepEqual(expected.enabled_subjects, ["math", "vocab", "reading", "writing", "major"]);
    assert.ok(expected.counts.math > 0);

    // 配置存储：缺失、损坏、非法路径
    const dataDir = path.join(tmp, "data-a");
    await mkdir(dataDir, { recursive: true });
    const store = new KaoyanConfigStore();
    await store.load(dataDir);
    assert.deepEqual(store.state, { kind: "unconfigured" });
    await writeFile(path.join(dataDir, "kaoyan-config.json"), "{ broken", "utf8");
    await store.load(dataDir);
    assert.equal(store.state.kind, "invalid");
    assert.equal((await store.save({ profilePath: "relative/profile.json", skillsRoot: KAOYAN_REPO })).ok, false);
    assert.equal((await store.save({ profilePath: fixture.profilePath, skillsRoot: tmp })).ok, false);
    assert.equal(existsSync(path.join(dataDir, "kaoyan-config.json")), true, "失败的保存不得改写文件");
    assert.equal((await store.save({ profilePath: fixture.profilePath, skillsRoot: KAOYAN_REPO })).ok, true);

    // 未配置
    const emptyDir = path.join(tmp, "data-empty");
    await mkdir(emptyDir, { recursive: true });
    const unconfigured = await makeService(emptyDir);
    services.push(unconfigured);
    const unconfiguredApi = createKaoyanApiHandler(unconfigured);
    assert.deepEqual(await call(unconfiguredApi, "/api/kaoyan/status"), { status: 200, body: { state: "unconfigured" } });
    assert.deepEqual((await call(unconfiguredApi, "/api/kaoyan/model")).body, { state: "unconfigured" });
    assert.equal(unconfigured.bridgePid, null, "未配置时不应启动 Python");

    // 已配置：status.inspect 与 CLI 逐项一致
    const service = await makeService(dataDir);
    services.push(service);
    const api = createKaoyanApiHandler(service);
    const status = await call(api, "/api/kaoyan/status");
    assert.equal(status.status, 200);
    assert.equal(status.body.state, "ready", JSON.stringify(status.body));
    assert.equal(status.body.inspect.as_of, testDate);
    assert.deepEqual(status.body.inspect, expected);
    assert.deepEqual(Object.keys(status.body.inspect), Object.keys(expected));
    const pid = service.bridgePid;
    assert.ok(pid && pidAlive(pid));

    const model = await call(api, "/api/kaoyan/model");
    assert.equal(model.status, 200);
    assert.equal(model.body.as_of, testDate);
    assert.deepEqual(model.body.enabled_subjects, expected.enabled_subjects);
    assert.deepEqual(model.body.subject_status, expected.subject_status);
    assert.deepEqual(
      Object.fromEntries(Object.entries(model.body.tables).map(([k, rows]) => [k, rows.length])),
      expected.counts,
    );
    assert.deepEqual(model.body.quality_warnings, expected.quality_warnings);
    assert.equal(model.body.input_hash, expected.input_hash);
    assert.equal(model.body.weekly.sheets.length, expected.weekly_sheets);

    const refreshed = await call(api, "/api/kaoyan/refresh", "POST");
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.body.input_hash, expected.input_hash);
    assert.deepEqual(refreshed.body.enabled_subjects, expected.enabled_subjects);
    assert.equal(service.bridgePid, pid, "同一配置复用同一个常驻子进程");

    // 方法与路径错误，形状同 desktop-api
    assert.deepEqual(await call(api, "/api/kaoyan/status", "POST"), {
      status: 405,
      body: { error: { code: "METHOD_NOT_ALLOWED", message: "Method not allowed" } },
    });
    assert.equal((await call(api, "/api/kaoyan/refresh", "GET")).status, 405);
    assert.deepEqual(await call(api, "/api/kaoyan/nope"), {
      status: 404,
      body: { error: { code: "NOT_FOUND", message: "Not Found" } },
    });

    // 崩溃恢复：杀掉子进程后，下一次请求重启一次并成功
    process.kill(pid, "SIGKILL");
    const afterCrash = await call(api, "/api/kaoyan/model");
    assert.equal(afterCrash.status, 200);
    assert.equal(afterCrash.body.input_hash, expected.input_hash, JSON.stringify(afterCrash.body).slice(0, 300));
    const restartedPid = service.bridgePid;
    assert.ok(restartedPid && restartedPid !== pid && pidAlive(restartedPid));

    // 配置损坏 -> error，可读信息
    const brokenDir = path.join(tmp, "data-broken");
    await mkdir(brokenDir, { recursive: true });
    await writeFile(
      path.join(brokenDir, "kaoyan-config.json"),
      JSON.stringify({ profilePath: path.join(tmp, "missing-profile.json"), skillsRoot: KAOYAN_REPO }),
      "utf8",
    );
    const broken = await makeService(brokenDir);
    services.push(broken);
    const brokenStatus = await call(createKaoyanApiHandler(broken), "/api/kaoyan/status");
    assert.equal(brokenStatus.body.state, "error");
    assert.match(brokenStatus.body.message, /profile\.json/);

    // profile 内容非法 -> Python 报错 -> error
    const badProfile = path.join(tmp, "bad-profile.json");
    await writeFile(badProfile, "[1,2]", "utf8");
    const badDir = path.join(tmp, "data-bad");
    await mkdir(badDir, { recursive: true });
    await writeFile(path.join(badDir, "kaoyan-config.json"), JSON.stringify({ profilePath: badProfile, skillsRoot: KAOYAN_REPO }), "utf8");
    const bad = await makeService(badDir);
    services.push(bad);
    const badStatus = await call(createKaoyanApiHandler(bad), "/api/kaoyan/status");
    assert.equal(badStatus.body.state, "error", JSON.stringify(badStatus.body));

    // Python 缺失
    const missing = await makeService(dataDir, { pythonBin: path.join(tmp, "no-such-python3") });
    services.push(missing);
    const missingApi = createKaoyanApiHandler(missing);
    const missingStatus = await call(missingApi, "/api/kaoyan/status");
    assert.equal(missingStatus.status, 200);
    assert.equal(missingStatus.body.state, "python-missing", JSON.stringify(missingStatus.body));
    assert.equal((await call(missingApi, "/api/kaoyan/refresh", "POST")).body.state, "python-missing");

    const auditLog = path.join(tmp, "audit.log");
    const auditBridgeScript = path.join(tmp, "audit-bridge.py");
    const hookScript = [
      "import os, sys, runpy",
      "LOG = os.environ['KAOYAN_AUDIT_LOG']",
      "TARGET = os.path.realpath(os.environ['KAOYAN_DISABLED_DIR'])",
      "def _hook(event, args):",
      "    if event in ('open', 'os.listdir', 'os.scandir') and args:",
      "        p = args[0]",
      "        if isinstance(p, int) or p is None:",
      "            return",
      "        try:",
      "            rp = os.path.realpath(os.fsdecode(p))",
      "        except Exception:",
      "            return",
      "        if rp.lower() == TARGET.lower() or rp.lower().startswith(TARGET.lower() + os.sep):",
      "            with open(LOG, 'a', encoding='utf-8') as fh:",
      "                fh.write(event + ' ' + rp + '\\n')",
      "sys.addaudithook(_hook)",
      `runpy.run_path(${JSON.stringify(BRIDGE_PY)}, run_name='__main__')`,
    ].join("\n");
    await writeFile(auditBridgeScript, hookScript + "\n", "utf8");
    process.env.KAOYAN_AUDIT_LOG = auditLog;
    process.env.KAOYAN_DISABLED_DIR = fixture.disabledDir;
    const audited = await makeService(dataDir, { scriptPath: auditBridgeScript });
    services.push(audited);
    const auditedApi = createKaoyanApiHandler(audited);
    const auditedStatus = await call(auditedApi, "/api/kaoyan/status");
    assert.equal(auditedStatus.body.state, "ready", JSON.stringify(auditedStatus.body));
    assert.deepEqual(auditedStatus.body.inspect, expected);
    await call(auditedApi, "/api/kaoyan/model");
    await call(auditedApi, "/api/kaoyan/refresh", "POST");
    // 阳性对照：启用全部科目时，audit hook 必须能记录到 politics 目录访问，证明钩子有效
    const allEnabled = path.join(fixture.workspace, "profile-all.json");
    const profileObj = JSON.parse(await readFile(fixture.profilePath, "utf8"));
    profileObj.enabled_subjects = ["math", "vocab", "reading", "writing", "politics", "major"];
    await writeFile(allEnabled, JSON.stringify(profileObj), "utf8");
    const controlDir = path.join(tmp, "data-control");
    await mkdir(controlDir, { recursive: true });
    await writeFile(path.join(controlDir, "kaoyan-config.json"), JSON.stringify({ profilePath: allEnabled, skillsRoot: KAOYAN_REPO }), "utf8");
    const hitsBeforeControl = existsSync(auditLog) ? readFileSync(auditLog, "utf8") : "";
    assert.equal(hitsBeforeControl, "", "禁用科目目录被访问：\n" + hitsBeforeControl);
    const control = await makeService(controlDir, { scriptPath: auditBridgeScript });
    services.push(control);
    assert.equal((await call(createKaoyanApiHandler(control), "/api/kaoyan/status")).body.state, "ready");
    const controlHits = readFileSync(auditLog, "utf8");
    assert.ok(controlHits.toLowerCase().includes(fixture.disabledDir.toLowerCase()), "阳性对照未触发 audit hook，钩子无效");
    await rm(allEnabled);

    // close() 后子进程退出
    const pids = services.map((s) => s.bridgePid).filter((p) => p !== null);
    for (const s of services) {
      await s.close();
    }
    for (const p of pids) {
      assert.equal(pidAlive(p), false, "close() 后桥接进程仍在：" + p);
    }

    const after = { fixture: await treeSha256(tmp), repo: await treeSha256(KAOYAN_REPO) };
    assert.deepEqual(after.repo, before.repo, "kaoyan-skills 发生变化");
    assert.deepEqual(await treeSha256(fixture.workspace), before.fixture, "夹具目录发生变化");
  } finally {
    for (const s of services) {
      await s.close().catch(() => undefined);
    }
    delete process.env.KAOYAN_AUDIT_LOG;
    delete process.env.KAOYAN_DISABLED_DIR;
    if (previousDate === undefined) delete process.env.WORKBENCH_TEST_DATE;
    else process.env.WORKBENCH_TEST_DATE = previousDate;
    if (previousAllow === undefined) delete process.env.WORKBENCH_ALLOW_TEST_CLOCK;
    else process.env.WORKBENCH_ALLOW_TEST_CLOCK = previousAllow;
    await rm(tmp, { recursive: true, force: true });
  }
});

test("KaoyanBridge：保留继承的 PYTHONPATH 并优先使用 dashboard 脚本目录", async () => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-kaoyan-pythonpath-"));
  const previousPythonPath = process.env.PYTHONPATH;
  const bridge = new KaoyanBridge({ scriptPath: BRIDGE_PY });
  try {
    const { profilePath } = await createKaoyanFixture(tmp);
    await writeFile(
      path.join(tmp, "sitecustomize.py"),
      [
        "import os, sys",
        "from pathlib import Path",
        "if Path(sys.argv[0]).name == 'kaoyan-bridge.py':",
        "    Path(__file__).with_name('pythonpath.txt').write_text(os.environ['PYTHONPATH'], encoding='utf-8')",
      ].join("\n"),
      "utf8",
    );
    process.env.PYTHONPATH = tmp;
    const result = await bridge.request("inspect", { profilePath, skillsRoot: KAOYAN_REPO });
    assert.equal(result.state, "ok", JSON.stringify(result));
    const pythonPath = await readFile(path.join(tmp, "pythonpath.txt"), "utf8");
    assert.deepEqual(pythonPath.split(path.delimiter), [path.dirname(DASHBOARD_PY), tmp]);
  } finally {
    if (previousPythonPath === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = previousPythonPath;
    await bridge.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test("P0-1：Python 真实探活、Windows 候选顺序与 py -3、自定义路径校验/不回落、缓存失效与 stderr 环形缓冲", async () => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-p01-python-"));
  const services = [];
  try {
    const fixture = await createKaoyanFixture(tmp);
    const makeScript = async (dir, name, body) => {
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, name);
      await writeFile(file, body, "utf8");
      await chmod(file, 0o755);
      return file;
    };

    let goodPy;
    let badCustom;
    if (process.platform === "win32") {
      const dZero = path.join(tmp, "bin-zero");
      const dBat = path.join(tmp, "bin-bat");
      await mkdir(dZero, { recursive: true });
      await mkdir(dBat, { recursive: true });
      await writeFile(path.join(dZero, "python.exe"), "", "utf8");
      await writeFile(path.join(dBat, "python.bat"), "@echo off\r\nexit /b 0\r\n", "utf8");
      const realPyDir = path.dirname(REAL_PYTHON_EXE);
      invalidatePythonLaunchCache();
      const resolved = await resolvePythonLaunch({
        platform: "win32",
        env: { PATH: [dZero, dBat, realPyDir].join(path.delimiter) },
      });
      assert.equal(resolved.ok, true, JSON.stringify(resolved));
      assert.equal(resolved.command.toLowerCase(), REAL_PYTHON_EXE.toLowerCase());
      goodPy = REAL_PYTHON_EXE;
      badCustom = process.execPath;
    } else {
      // 1) PATH 中先出现 0 字节桩、再出现退出码 9009、再出现旧版本模拟，最后才是可用 python3
      const dZero = path.join(tmp, "bin-zero");
      const d9009 = path.join(tmp, "bin-9009");
      const dOld = path.join(tmp, "bin-old");
      const dGood = path.join(tmp, "bin-good");
      await mkdir(dZero, { recursive: true });
      await writeFile(path.join(dZero, "python3"), "", "utf8");
      await chmod(path.join(dZero, "python3"), 0o755);
      await makeScript(d9009, "python3", "#!/bin/sh\nexit 9009\n");
      await makeScript(dOld, "python3", "#!/bin/sh\nexit 1\n");
      const execPython = `exec '${REAL_PYTHON_EXE.replaceAll("'", "'\"'\"'")}' "$@"\n`;
      goodPy = await makeScript(dGood, "python3", "#!/bin/sh\n" + execPython);

      invalidatePythonLaunchCache();
      const resolved = await resolvePythonLaunch({
        platform: "linux",
        env: { PATH: [dZero, d9009, dOld, dGood].join(path.delimiter) },
      });
      assert.deepEqual(resolved, { ok: true, command: goodPy, prefixArgs: [] });

      // 2) Windows 候选顺序：python -> py -3 -> python3；python 失败时命中 py 且带 prefixArgs: ["-3"]
      const dWin = path.join(tmp, "bin-win");
      await makeScript(dWin, "python", "#!/bin/sh\nexit 9009\n");
      const winPyLauncher = await makeScript(
        dWin,
        "py",
        "#!/bin/sh\nif [ \"$1\" != \"-3\" ]; then exit 2; fi\nshift\n" + execPython,
      );
      await makeScript(dWin, "python3", "#!/bin/sh\n" + execPython);
      invalidatePythonLaunchCache();
      const winResolved = await resolvePythonLaunch({
        platform: "win32",
        env: { PATH: dWin },
      });
      assert.deepEqual(winResolved, { ok: true, command: winPyLauncher, prefixArgs: ["-3"] });

      // 3) 缓存命中与失效：删除 goodPy 后未清缓存仍命中缓存；清缓存后重新探活失败
      const dCache = path.join(tmp, "bin-cache");
      const cachePy = await makeScript(dCache, "python3", "#!/bin/sh\n" + execPython);
      invalidatePythonLaunchCache();
      const first = await resolvePythonLaunch({ platform: "linux", env: { PATH: dCache } });
      assert.equal(first.ok, true);
      await rm(cachePy);
      const cached = await resolvePythonLaunch({ platform: "linux", env: { PATH: dCache } });
      assert.deepEqual(cached, first, "未失效前应命中缓存");
      invalidatePythonLaunchCache();
      const afterInvalidate = await resolvePythonLaunch({ platform: "linux", env: { PATH: dCache } });
      assert.equal(afterInvalidate.ok, false);
      assert.ok(afterInvalidate.message.includes("3.10+"), afterInvalidate.message);

      badCustom = await makeScript(path.join(tmp, "custom"), "bad-py", "#!/bin/sh\nexit 9009\n");
    }

    // 4) 自定义 pythonPath 配置校验、旧配置兼容、失败不回落自动探测、清空回到自动探测
    const dataDir = path.join(tmp, "data-custom");
    await mkdir(dataDir, { recursive: true });
    // 旧格式（无 pythonPath）继续有效
    await writeFile(
      path.join(dataDir, "kaoyan-config.json"),
      JSON.stringify({ profilePath: fixture.profilePath, skillsRoot: KAOYAN_REPO }),
      "utf8",
    );
    const store = new KaoyanConfigStore();
    await store.load(dataDir);
    assert.equal(store.state.kind, "configured");
    assert.equal(store.state.config.pythonPath, undefined);

    // 相对路径拒绝且不覆盖已有文件
    const relRes = await store.save({
      profilePath: fixture.profilePath,
      skillsRoot: KAOYAN_REPO,
      pythonPath: "relative/python3",
    });
    assert.equal(relRes.ok, false);
    assert.equal(store.state.kind, "configured");
    assert.equal(store.state.config.pythonPath, undefined);

    // 保存一个坏的自定义路径（存在但探活失败），桥接应报 python-missing 且绝不回落 PATH
    const savedBad = await store.save({
      profilePath: fixture.profilePath,
      skillsRoot: KAOYAN_REPO,
      pythonPath: badCustom,
    });
    assert.equal(savedBad.ok, true);
    const svc = new KaoyanService({ config: store, createBridge: () => new KaoyanBridge({ scriptPath: BRIDGE_PY }) });
    services.push(svc);
    invalidatePythonLaunchCache();
    const badStatus = await svc.status();
    assert.equal(badStatus.state, "python-missing", JSON.stringify(badStatus));
    assert.ok(badStatus.message.toLowerCase().includes(badCustom.toLowerCase()), badStatus.message);

    // 换成可用的自定义路径，保存后清缓存并成功就绪
    const savedGood = await store.save({
      profilePath: fixture.profilePath,
      skillsRoot: KAOYAN_REPO,
      pythonPath: goodPy,
    });
    assert.equal(savedGood.ok, true);
    await svc.close();
    const goodStatus = await svc.status();
    assert.equal(goodStatus.state, "ready", JSON.stringify(goodStatus));

    // 清空自定义路径回到自动探测
    const savedAuto = await store.save({
      profilePath: fixture.profilePath,
      skillsRoot: KAOYAN_REPO,
      pythonPath: "",
    });
    assert.equal(savedAuto.ok, true);
    assert.equal(savedAuto.config.pythonPath, undefined);
    await svc.close();
    const autoStatus = await svc.status();
    assert.equal(autoStatus.state, "ready", JSON.stringify(autoStatus));

    // 5) stderr 环形缓冲：非 0 退出时错误含尾部摘要，UTF-8 无乱码，长度不超过 ~4KB
    const noisyScript = path.join(tmp, "noisy-bridge.py");
    await writeFile(
      noisyScript,
      [
        "import sys",
        "sys.stderr.write('HEAD_MARKER_' + ('中' * 2500) + 'TAIL_MARKER_END\\n')",
        "sys.stderr.flush()",
        "sys.exit(7)",
      ].join("\n"),
      "utf8",
    );
    const noisyBridge = new KaoyanBridge({ scriptPath: noisyScript });
    const noisyResult = await noisyBridge.request("inspect", {
      profilePath: fixture.profilePath,
      skillsRoot: KAOYAN_REPO,
    });
    await noisyBridge.close();
    assert.equal(noisyResult.state, "error", JSON.stringify(noisyResult));
    assert.ok(noisyResult.message.includes("TAIL_MARKER_END"), noisyResult.message);
    assert.equal(noisyResult.message.includes("HEAD_MARKER_"), false, "超长 stderr 头部应被截断");
    assert.equal(noisyResult.message.includes("\uFFFD"), false, "UTF-8 截断处不应产生替换字符");
    const stderrPart = noisyResult.message.split("stderr:\n")[1] ?? "";
    assert.ok(Buffer.byteLength(stderrPart, "utf8") <= 4096, "stderr 摘要字节数超限：" + Buffer.byteLength(stderrPart, "utf8"));
  } finally {
    invalidatePythonLaunchCache();
    for (const s of services) {
      await s.close().catch(() => undefined);
    }
    await rm(tmp, { recursive: true, force: true });
  }
});

test("07：错位响应与混杂输出立即隔离，不交给下一次请求", async (t) => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "bridge-07-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const scriptPath = path.join(tmp, "wrong.py");
  const { profilePath } = await createKaoyanFixture(tmp);
  for (const output of ["r['id']='old'", "print('noise')", "suffix='extra'"]) {
    await writeFile(scriptPath, [
      "import json, sys",
      "for line in sys.stdin:",
      "    r=json.loads(line); suffix=''",
      "    " + output,
      "    print(json.dumps(dict(r,ok=True,inspect={}))+'\\n'+suffix,flush=True)",
    ].join("\n"));
    const bridge = new KaoyanBridge({ scriptPath });
    try {
      const result = await bridge.request("inspect", { profilePath, skillsRoot: KAOYAN_REPO });
      assert.equal(result.state, "error");
      assert.equal(bridge.pid, null);
    } finally {
      await bridge.close();
    }
  }
});

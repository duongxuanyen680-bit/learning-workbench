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

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KAOYAN_REPO = "/workspace/kaoyan-skills";
const DASHBOARD_PY = path.join(KAOYAN_REPO, "skills", "kaoyan-dashboard", "scripts", "dashboard.py");
const BRIDGE_PY = path.join(root, "apps", "desktop", "src", "kaoyan-bridge.py");
const PY_ENV = { PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" };

register(pathToFileURL(path.join(root, "scripts", "load-ts.mjs")));

const { KaoyanConfigStore } = await import(pathToFileURL(path.join(root, "apps", "desktop", "src", "kaoyan-config.ts")).href);
const { KaoyanBridge } = await import(pathToFileURL(path.join(root, "apps", "desktop", "src", "kaoyan-bridge.ts")).href);
const { KaoyanService, createKaoyanApiHandler } = await import(
  pathToFileURL(path.join(root, "apps", "desktop", "src", "kaoyan-api.ts")).href
);

/** 在临时目录生成只读夹具：复用 kaoyan-dashboard 自带的种子数据，禁用 politics，并在其目录放哨兵文件。 */
export async function createKaoyanFixture(baseDir) {
  const ws = path.join(baseDir, "kaoyan-ws");
  await mkdir(ws, { recursive: true });
  execFileSync(
    "python3",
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

export function cliInspect(profilePath) {
  const stdout = execFileSync("python3", ["-B", DASHBOARD_PY, "inspect", "--config", profilePath, "--format", "json"], {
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

test("舱 2 桥接：inspect 逐项一致、禁用科目零访问、降级、崩溃恢复与只读校验", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "workbench-kaoyan-unit-"));
  const services = [];
  try {
    const fixture = await createKaoyanFixture(tmp);
    const before = { fixture: await treeSha256(fixture.workspace), repo: await treeSha256(KAOYAN_REPO) };
    const expected = cliInspect(fixture.profilePath);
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
    assert.deepEqual(status.body.inspect, expected);
    assert.deepEqual(Object.keys(status.body.inspect), Object.keys(expected));
    const pid = service.bridgePid;
    assert.ok(pid && pidAlive(pid));

    const model = await call(api, "/api/kaoyan/model");
    assert.equal(model.status, 200);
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

    // 禁用科目零访问：用 audit hook 包装的 Python 运行桥接
    const auditLog = path.join(tmp, "audit.log");
    const wrapper = path.join(tmp, "audit-python.sh");
    const hook = [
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
      "        if rp == TARGET or rp.startswith(TARGET + os.sep):",
      "            with open(LOG, 'a', encoding='utf-8') as fh:",
      "                fh.write(event + ' ' + rp + '\\n')",
      "sys.addaudithook(_hook)",
      "argv = sys.argv[1:]",
      "while argv and argv[0].startswith('-'):",
      "    argv = argv[1:]",
      "sys.argv = argv",
      "runpy.run_path(argv[0], run_name='__main__')",
    ].join("\n");
    await writeFile(wrapper, "#!/bin/sh\nexec /usr/bin/python3 -c \"" + hook.replace(/"/g, '\\"') + "\" \"$@\"\n", "utf8");
    await chmod(wrapper, 0o755);
    process.env.KAOYAN_AUDIT_LOG = auditLog;
    process.env.KAOYAN_DISABLED_DIR = fixture.disabledDir;
    const audited = await makeService(dataDir, { pythonBin: wrapper });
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
    const control = await makeService(controlDir, { pythonBin: wrapper });
    services.push(control);
    assert.equal((await call(createKaoyanApiHandler(control), "/api/kaoyan/status")).body.state, "ready");
    const controlHits = readFileSync(auditLog, "utf8");
    assert.ok(controlHits.includes(fixture.disabledDir), "阳性对照未触发 audit hook，钩子无效");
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
    assert.deepEqual(after.repo, before.repo, "/workspace/kaoyan-skills 发生变化");
    assert.deepEqual(await treeSha256(fixture.workspace), before.fixture, "夹具目录发生变化");
  } finally {
    for (const s of services) {
      await s.close().catch(() => undefined);
    }
    delete process.env.KAOYAN_AUDIT_LOG;
    delete process.env.KAOYAN_DISABLED_DIR;
    await rm(tmp, { recursive: true, force: true });
  }
});

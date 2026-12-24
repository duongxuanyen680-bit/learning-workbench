import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packRoot = path.join(root, "dist-pack");
const linuxDir = path.join(packRoot, "workbench-linux-x64");
const winDir = path.join(packRoot, "workbench-win32-x64");
const winZip = path.join(packRoot, "workbench-win32-x64-portable.zip");
const migrationCount = readdirSync(path.join(root, "worker", "migrations")).filter((name) => name.endsWith(".sql")).length;

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function walk(dir, files = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else files.push(full);
  }
  return files;
}

function requireArtifact(target, hint) {
  assert.ok(existsSync(target), `缺少 ${path.relative(root, target)}，请先运行 ${hint}`);
}

function assertAppLayout(appDir) {
  const app = path.join(appDir, "resources", "app");
  for (const rel of [
    "package.json",
    "dist/main.mjs",
    "dist/preload.cjs",
    "dist/kaoyan-bridge.py",
    "web/index.html",
    "migrations/0001_init.sql",
    "migrations/0017_review_item_created_at.sql",
  ]) {
    assert.ok(existsSync(path.join(app, rel)), `${path.relative(root, app)} 缺少 ${rel}`);
  }
  for (const rel of ["web/assets", "web/pdfjs"]) {
    assert.ok(statSync(path.join(app, rel)).isDirectory(), `${path.relative(root, app)} 缺少目录 ${rel}`);
  }
  const sql = readdirSync(path.join(app, "migrations")).filter((name) => name.endsWith(".sql"));
  assert.equal(sql.length, migrationCount, "打包的 SQL 迁移数量应与 worker/migrations 一致");
  assert.equal(migrationCount, 17);
  assert.deepEqual(readdirSync(app).sort(), ["dist", "migrations", "package.json", "web"]);
  const manifest = JSON.parse(readFileSync(path.join(app, "package.json"), "utf8"));
  assert.equal(manifest.main, "dist/main.mjs");
  assert.equal(manifest.type, "module");

  const bridge = readFileSync(path.join(app, "dist", "kaoyan-bridge.py"), "utf8");
  assert.match(bridge, /collect_data/);
  for (const writeCall of ["grade-batch", "update-redo", "upsert", "local_store", "weekly_review", "build_dashboard("]) {
    assert.ok(!bridge.includes(writeCall), `只读桥不应包含写回调用：${writeCall}`);
  }

  // 不打包 node_modules、Python 解释器、kaoyan-skills 或任何用户数据
  const all = walk(appDir);
  for (const file of all) {
    const rel = path.relative(appDir, file);
    assert.ok(!rel.split(path.sep).includes("node_modules"), `不应打包 node_modules：${rel}`);
    assert.ok(!/kaoyan-skills/i.test(rel), `不应打包 kaoyan-skills：${rel}`);
    assert.ok(!/(^|[\\/])python[\d.]*(\.exe)?$/i.test(rel), `不应打包 Python：${rel}`);
    assert.ok(!/\.(sqlite|sqlite3|db)$/i.test(rel) && path.basename(rel) !== "desktop-settings.json", `安装目录不应含用户数据：${rel}`);
    assert.ok(!rel.split(path.sep).includes("__pycache__"), `不应出现 __pycache__：${rel}`);
  }
  // 应用自身文件不得含开发机绝对路径（Electron 二进制内是 Chromium DevTools 的 models/workspace/ 源码名，不在此检查范围）
  for (const file of walk(app)) {
    const text = readFileSync(file, "latin1");
    assert.ok(!text.includes("/workspace/"), `${path.relative(root, file)} 含开发机路径 /workspace/`);
    assert.ok(!text.includes(root), `${path.relative(root, file)} 含仓库绝对路径`);
  }
}

function descendants(rootPid) {
  const rows = execFileSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" })
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid, ppid]) => Number.isInteger(pid) && Number.isInteger(ppid));
  const seen = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const [pid, ppid] of rows) {
      if (ppid === current && !seen.has(pid)) {
        seen.add(pid);
        queue.push(pid);
      }
    }
  }
  return [...seen];
}

test("Linux 打包产物结构完整，且不含 node_modules、Python、kaoyan-skills 或开发机路径", () => {
  requireArtifact(path.join(linuxDir, "workbench"), "npm run pack:linux");
  assert.ok(statSync(path.join(linuxDir, "workbench")).mode & 0o111, "workbench 应可执行");
  assertAppLayout(linuxDir);
});

test("Linux 打包产物冷启动：窗口渲染侧栏，数据落在临时 --user-data-dir，重启后仍在", async (t) => {
  const binary = path.join(linuxDir, "workbench");
  requireArtifact(binary, "npm run pack:linux");
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "workbench-pack-cold-"));
  const sqlite = path.join(userDataDir, "workbench.sqlite");
  try {
    const started = Date.now();
    let app = await electron.launch({
      executablePath: binary,
      args: ["--no-sandbox", `--user-data-dir=${userDataDir}`],
      cwd: os.tmpdir(),
      env: cleanEnv(),
    });
    try {
      const page = await app.firstWindow();
      await page.locator("nav.side").waitFor({ timeout: 30000 });
      const elapsed = Date.now() - started;
      t.diagnostic(`Linux 打包冷启动到侧栏出现：${elapsed}ms`);
      assert.ok(elapsed < 30000, `冷启动超过 30000ms：${elapsed}ms`);
      assert.equal(page.url(), "workbench://app/");
      assert.match(await page.title(), /学习工作台/);
      assert.ok(existsSync(sqlite), `临时用户目录应生成 workbench.sqlite：${sqlite}`);
    } finally {
      await app.close();
    }
    const sizeAfterFirst = statSync(sqlite).size;

    app = await electron.launch({
      executablePath: binary,
      args: ["--no-sandbox", `--user-data-dir=${userDataDir}`],
      cwd: os.tmpdir(),
      env: cleanEnv(),
    });
    try {
      const page = await app.firstWindow();
      await page.locator("nav.side").waitFor({ timeout: 30000 });
      assert.ok(statSync(sqlite).size >= sizeAfterFirst, "重启后数据库应保留");
    } finally {
      await app.close();
    }
    assert.ok(!existsSync(path.join(linuxDir, "workbench.sqlite")), "打包根目录不应出现 workbench.sqlite");
    assert.deepEqual(walk(linuxDir).filter((file) => /\.sqlite/.test(file)), []);
  } finally {
    await rm(userDataDir, { recursive: true, force: true });
  }
});

test("Linux 打包产物运行时不监听任何业务 TCP 端口", async (t) => {
  const binary = path.join(linuxDir, "workbench");
  requireArtifact(binary, "npm run pack:linux");
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "workbench-pack-noport-"));
  const child = spawn(binary, ["--no-sandbox", `--user-data-dir=${userDataDir}`], {
    cwd: os.tmpdir(),
    env: cleanEnv(),
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  try {
    const sqlite = path.join(userDataDir, "workbench.sqlite");
    const deadline = Date.now() + 30000;
    while (!existsSync(sqlite)) {
      if (child.exitCode !== null) throw new Error(`打包产物提前退出 ${child.exitCode}：${stderr}`);
      if (Date.now() > deadline) throw new Error(`等待 ${sqlite} 超时：${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const pids = descendants(child.pid);
    const ss = execFileSync("ss", ["-ltnp"], { encoding: "utf8" });
    const patterns = pids.map((pid) => new RegExp(`\\bpid=${pid}\\b`));
    const listening = ss.split(/\r?\n/).filter((line) => patterns.some((pattern) => pattern.test(line)));
    t.diagnostic(`打包产物进程树 PID：${pids.join(", ")}`);
    assert.ok(pids.length >= 1);
    assert.deepEqual(listening, [], `检测到意外监听端口：${listening.join("; ")}`);
  } finally {
    for (const pid of descendants(child.pid)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // 已退出
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    await rm(userDataDir, { recursive: true, force: true });
  }
});

test("win32-x64 打包产物结构：workbench.exe 为 PE 文件，布局与迁移齐全", (t) => {
  const exe = path.join(winDir, "workbench.exe");
  requireArtifact(exe, "npm run pack:win");
  assert.equal(readFileSync(exe).subarray(0, 2).toString("latin1"), "MZ");
  assertAppLayout(winDir);
  t.diagnostic("WINDOWS_RUNTIME_NOT_EXECUTED：win32-x64 产物仅做结构校验，未在 Windows 上运行。");
  console.log("WINDOWS_RUNTIME_NOT_EXECUTED");
});

test("win32-x64 便携 zip 可由 zipfile 列出 workbench.exe 与 resources/app", () => {
  requireArtifact(winZip, "npm run pack:win");
  const names = JSON.parse(execFileSync("python3", ["-B", "-c", "import json, sys, zipfile; print(json.dumps(zipfile.ZipFile(sys.argv[1]).namelist()))", winZip], {
    encoding: "utf8",
    env: cleanEnv({ PYTHONDONTWRITEBYTECODE: "1" }),
  }));
  for (const name of ["workbench.exe", "resources/app/package.json", "resources/app/dist/main.mjs", "resources/app/dist/kaoyan-bridge.py", "resources/app/web/index.html", "resources/app/migrations/0017_review_item_created_at.sql"]) {
    assert.ok(names.includes(name), `zip 缺少 ${name}`);
  }
  assert.ok(!names.some((name) => /kaoyan-skills|node_modules|\.sqlite$/i.test(name)));
});

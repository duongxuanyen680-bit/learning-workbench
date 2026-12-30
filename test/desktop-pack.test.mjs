import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright";
import { Data, NtExecutable, NtExecutableResource, Resource } from "resedit";
import {
  collectProcessTree,
  queryListeningPortsForPids,
  resolvePythonBin,
  stopProcessTree,
} from "../scripts/desktop-session.mjs";
import { BUILD_INFO, CHECKSUMS, GUIDE, checksumsOf, packIsCurrent, readBuildInfo, sha256File, sourceInfo } from "../scripts/pack-info.mjs";
import { realTmpdir, runNpm } from "../scripts/test-helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packRoot = path.join(root, "dist-pack");
const linuxDir = path.join(packRoot, "workbench-linux-x64");
const winDir = path.join(packRoot, "workbench-win32-x64");
const winZip = path.join(packRoot, "workbench-win32-x64-portable.zip");
const migrationCount = readdirSync(path.join(root, "worker", "migrations")).filter((name) => name.endsWith(".sql")).length;
const rootVersion = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;

function cleanEnv(extra = {}) {
  const env = { WORKBENCH_DISABLE_EXTERNAL_OPEN: "1", ...process.env, ...extra };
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

function ensureNativeArtifact(t) {
  const binary = path.join(nativeAppDir, nativeBinary);
  if (!existsSync(binary) || !packIsCurrent(nativeAppDir)) {
    const script = process.platform === "win32" ? "pack:win" : "pack:linux";
    t.diagnostic(`${path.relative(root, binary)} 缺失或不是当前提交，运行 npm run ${script}`);
    runNpm(["run", script], { cwd: root, stdio: "inherit" });
  }
}

function assertAppLayout(appDir) {
  assert.equal(readFileSync(path.join(appDir, CHECKSUMS), "utf8"), checksumsOf(appDir), "校验清单应与程序目录一致");
  const info = readBuildInfo(appDir);
  assert.equal(info.commit, sourceInfo().commit);
  assert.equal(info.version, rootVersion);
  assert.equal(info.databaseMigration, "0017_review_item_created_at.sql");
  assert.deepEqual(readFileSync(path.join(appDir, GUIDE)), readFileSync(path.join(root, "docs", "TRIAL-GUIDE.md")));
  assert.ok(!JSON.stringify(info).includes(root), BUILD_INFO + " 不应含开发机路径");
  const app = path.join(appDir, "resources", "app");
  for (const rel of [
    "package.json",
    "dist/main.mjs",
    "dist/mcp.cjs",
    "dist/MCP-LICENSES.txt",
    "dist/preload.cjs",
    "dist/kaoyan-bridge.py",
    "dist/kaoyan_verify.py",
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
  assert.equal(manifest.version, rootVersion);
  assert.notEqual(manifest.version, "0.0.0");

  const localesDir = path.join(appDir, "locales");
  assert.ok(existsSync(localesDir), "缺少 locales 目录");
  assert.deepEqual(readdirSync(localesDir).sort(), ["en-US.pak", "zh-CN.pak"]);

  const assets = readdirSync(path.join(app, "web", "assets"));
  assert.ok(assets.some((name) => /^KaTeX_.*\.woff2$/i.test(name)), "应保留 KaTeX .woff2 字体");
  assert.deepEqual(
    assets.filter((name) => /^KaTeX_.*\.(?:ttf|woff)$/i.test(name)),
    [],
    "不应打包冗余的 KaTeX .ttf/.woff 字体",
  );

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
  // 应用自身文件不得含开发机绝对路径（Electron 二进制内是 Chromium DevTools 的 models/workspace/ 源码名；排除 API 路由 /api/desktop/workspace/）
  for (const file of walk(app)) {
    const text = readFileSync(file, "latin1");
    assert.ok(!/(?:^|["'`\s(=:,]|file:\/\/)\/workspace\//.test(text), `${path.relative(root, file)} 含开发机路径 /workspace/`);
    assert.ok(!text.includes(root), `${path.relative(root, file)} 含仓库绝对路径`);
  }
}

async function runPackColdStart(t, appDir, binaryName, label) {
  const binary = path.join(appDir, binaryName);
  requireArtifact(binary, process.platform === "win32" ? "npm run pack:win" : "npm run pack:linux");
  const userDataDir = await mkdtemp(path.join(realTmpdir(), "workbench-pack-cold-"));
  const sqlite = path.join(userDataDir, "workbench.sqlite");
  const launchArgs = process.platform === "win32"
    ? [`--user-data-dir=${userDataDir}`]
    : ["--no-sandbox", `--user-data-dir=${userDataDir}`];
  const NOTE_TITLE = "PACK_PERSIST_CHECK";
  let createdId = null;
  try {
    const started = Date.now();
    let app = await electron.launch({
      executablePath: binary,
      args: launchArgs,
      cwd: realTmpdir(),
      env: cleanEnv(),
    });
    try {
      const page = await app.firstWindow();
      await page.locator("nav.side").waitFor({ timeout: 30000 });
      const elapsed = Date.now() - started;
      t.diagnostic(`${label} 打包冷启动到侧栏出现：${elapsed}ms (sandbox=${process.platform === "win32" ? "on" : "off"})`);
      assert.ok(elapsed < 30000, `冷启动超过 30000ms：${elapsed}ms`);
      assert.equal(page.url(), "workbench://app/");
      assert.match(await page.title(), /学习工作台/);
      assert.ok(existsSync(sqlite), `临时用户目录应生成 workbench.sqlite：${sqlite}`);
      const dialog = page.getByRole("dialog", { name: "选择数据目录" });
      try {
        await dialog.waitFor({ timeout: 3000 });
        await dialog.getByRole("button", { name: "使用默认目录", exact: true }).click();
        await dialog.waitFor({ state: "detached", timeout: 15000 });
      } catch {
        // already configured
      }
      const created = await page.evaluate(async (title) => {
        const res = await fetch("workbench://app/api/pages", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title, icon: null, parentId: null }),
        });
        return { status: res.status, text: await res.text() };
      }, NOTE_TITLE);
      assert.equal(created.status, 201, created.text);
      createdId = JSON.parse(created.text).id;
    } finally {
      await app.close();
    }
    const sizeAfterFirst = statSync(sqlite).size;

    app = await electron.launch({
      executablePath: binary,
      args: launchArgs,
      cwd: realTmpdir(),
      env: cleanEnv(),
    });
    try {
      const page = await app.firstWindow();
      await page.locator("nav.side").waitFor({ timeout: 30000 });
      assert.ok(statSync(sqlite).size >= sizeAfterFirst, "重启后数据库应保留");
      const listed = await page.evaluate(async () => {
        const res = await fetch("workbench://app/api/pages");
        return { status: res.status, text: await res.text() };
      });
      assert.equal(listed.status, 200, listed.text);
      const pages = JSON.parse(listed.text).pages ?? [];
      assert.ok(pages.some((item) => item.id === createdId && item.title === NOTE_TITLE), "重启后新建笔记应持久化");
    } finally {
      await app.close();
    }
    assert.ok(!existsSync(path.join(appDir, "workbench.sqlite")), "打包根目录不应出现 workbench.sqlite");
    assert.deepEqual(walk(appDir).filter((file) => /\.sqlite/.test(file)), []);
  } finally {
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function runPackZeroPorts(t, appDir, binaryName) {
  const binary = path.join(appDir, binaryName);
  requireArtifact(binary, process.platform === "win32" ? "npm run pack:win" : "npm run pack:linux");
  const userDataDir = await mkdtemp(path.join(realTmpdir(), "workbench-pack-noport-"));
  const launchArgs = process.platform === "win32"
    ? [`--user-data-dir=${userDataDir}`]
    : ["--no-sandbox", `--user-data-dir=${userDataDir}`];
  const child = spawn(binary, launchArgs, {
    cwd: realTmpdir(),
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
    const pids = collectProcessTree(child.pid);
    const { listeningLines } = queryListeningPortsForPids(pids);
    t.diagnostic(`打包产物进程树 PID：${pids.join(", ")}`);
    assert.ok(pids.length >= 1);
    assert.deepEqual(listeningLines, [], `检测到意外监听端口：${listeningLines.join("; ")}`);
  } finally {
    await stopProcessTree(child, () => (child.pid ? collectProcessTree(child.pid) : []));
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const nativeAppDir = process.platform === "win32" ? winDir : linuxDir;
const nativeBinary = process.platform === "win32" ? "workbench.exe" : "workbench";
const nativeLabel = process.platform === "win32" ? "Windows" : "Linux";

test(`${nativeLabel} 打包产物结构完整，且不含 node_modules、Python、kaoyan-skills 或开发机路径`, (t) => {
  ensureNativeArtifact(t);
  requireArtifact(path.join(nativeAppDir, nativeBinary), process.platform === "win32" ? "npm run pack:win" : "npm run pack:linux");
  if (process.platform !== "win32") {
    assert.ok(statSync(path.join(nativeAppDir, nativeBinary)).mode & 0o111, "workbench 应可执行");
  }
  assertAppLayout(nativeAppDir);
});

test(`${nativeLabel} 打包产物冷启动：窗口渲染侧栏，数据落在临时 --user-data-dir，重启后仍在`, async (t) => {
  ensureNativeArtifact(t);
  await runPackColdStart(t, nativeAppDir, nativeBinary, nativeLabel);
});

test(`${nativeLabel} 打包产物运行时不监听任何业务 TCP 端口`, async (t) => {
  ensureNativeArtifact(t);
  await runPackZeroPorts(t, nativeAppDir, nativeBinary);
});

test("win32-x64 打包产物结构：workbench.exe 为 PE 文件，布局、语言包裁剪与字体裁剪齐全", (t) => {
  const exe = path.join(winDir, "workbench.exe");
  if (process.platform !== "win32" && process.env.WORKBENCH_REQUIRE_WIN_PACK !== "1" && !existsSync(exe)) {
    t.diagnostic("WIN32_PACK_ARTIFACT_NOT_PRESENT");
    t.skip("win32-x64 artifact not prebuilt on non-Windows; run npm run pack:win or set WORKBENCH_REQUIRE_WIN_PACK=1");
    return;
  }
  requireArtifact(exe, "npm run pack:win");
  assert.equal(readFileSync(exe).subarray(0, 2).toString("latin1"), "MZ");
  assertAppLayout(winDir);
  const version = NtExecutableResource.from(NtExecutable.from(readFileSync(exe), { ignoreCert: true }));
  const [strings] = Resource.VersionInfo.fromEntries(version.entries).map((item) => item.getStringValues(item.getAllLanguagesForStringValues()[0]));
  assert.equal(strings.ProductName, "学习工作台");
  assert.equal(strings.FileDescription, "学习工作台");
  assert.equal(strings.ProductVersion, rootVersion);
  const icons = Data.IconFile.from(readFileSync(path.join(root, "apps", "desktop", "assets", "icon.ico"))).icons;
  assert.deepEqual(Resource.IconGroupEntry.fromEntries(version.entries)[0].icons.map((item) => item.width), icons.map((item) => item.width));  if (process.platform !== "win32") {
    t.diagnostic("WINDOWS_RUNTIME_NOT_EXECUTED：win32-x64 产物仅做结构校验，未在 Windows 上运行。");
    console.log("WINDOWS_RUNTIME_NOT_EXECUTED");
  }
});

test("win32-x64 便携 zip 可由 zipfile 列出 workbench.exe 与 resources/app", (t) => {
  if (process.platform !== "win32" && process.env.WORKBENCH_REQUIRE_WIN_PACK !== "1" && !existsSync(winZip)) {
    t.diagnostic("WIN32_PACK_ARTIFACT_NOT_PRESENT");
    t.skip("win32-x64 artifact not prebuilt on non-Windows; run npm run pack:win or set WORKBENCH_REQUIRE_WIN_PACK=1");
    return;
  }
  requireArtifact(winZip, "npm run pack:win");
  const all = JSON.parse(execFileSync(resolvePythonBin(), ["-B", "-c", "import json, sys, zipfile; print(json.dumps(zipfile.ZipFile(sys.argv[1]).namelist()))", winZip], {
    encoding: "utf8",
    env: cleanEnv({ PYTHONDONTWRITEBYTECODE: "1" }),
  }));
  const top = `workbench-${rootVersion}-win32-x64/`;
  assert.ok(all.every((name) => name.startsWith(top)), "zip 应只有带版本的顶层目录");
  const names = all.map((name) => name.slice(top.length));
  assert.equal(readFileSync(winZip + ".sha256", "utf8"), `${sha256File(winZip)}  ${path.basename(winZip)}\n`);
  for (const name of [
    BUILD_INFO,
    CHECKSUMS,
    GUIDE,
    "workbench.exe",
    "locales/zh-CN.pak",
    "locales/en-US.pak",
    "resources/app/package.json",
    "resources/app/dist/main.mjs",
    "resources/app/dist/mcp.cjs",
    "resources/app/dist/MCP-LICENSES.txt",
    "resources/app/dist/kaoyan-bridge.py",
    "resources/app/web/index.html",
    "resources/app/migrations/0017_review_item_created_at.sql",
  ]) {
    assert.ok(names.includes(name), `zip 缺少 ${name}`);
  }
  assert.ok(!names.some((name) => /^locales\/(?!zh-CN\.pak$|en-US\.pak$).+\.pak$/i.test(name)), "zip 包含多余的 locales 文件");
  assert.ok(!names.some((name) => /KaTeX_.*\.(?:ttf|woff)$/i.test(name)), "zip 包含多余的 KaTeX .ttf/.woff 字体");
  assert.ok(!names.some((name) => /kaoyan-skills|node_modules|\.sqlite$/i.test(name)));
});

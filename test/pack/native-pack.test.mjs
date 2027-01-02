/**
 * 原生包的冒烟测试。没有当前提交的包时跳过，设 WORKBENCH_REQUIRE_NATIVE_PACK=1 时必须有。
 * Linux 上要有显示器，用 xvfb-run -a 运行。
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { collectProcessTree, queryListeningPortsForPids, resolvePythonBin, stopProcessTree } from "../../scripts/desktop-session.mjs";
import {
  BUILD_INFO, CHECKSUMS, checksumsOf, GUIDE, listFiles, NATIVE_DIR, NATIVE_ZIP, WIN_ZIP, NOTICES, packIsCurrent, readBuildInfo, sha256File,
} from "../../scripts/pack-info.mjs";
import { MIGRATIONS_DIR, root } from "../../scripts/repo.mjs";
import { realTmpdir } from "../../scripts/test-helpers.mjs";
import { powershell } from "../helpers/windows-desktop.mjs";

const EXE = process.platform === "win32" ? ".exe" : "";
const program = path.join(NATIVE_DIR, `workbench${EXE}`);
const mcpProgram = path.join(NATIVE_DIR, `workbench-mcp${EXE}`);
const migrations = readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith(".sql")).sort();
const required = process.env.WORKBENCH_REQUIRE_NATIVE_PACK === "1";
const skip = !required && !(existsSync(program) && packIsCurrent(NATIVE_DIR))
  ? "没有当前提交的原生包；运行 npm run pack:native，或设 WORKBENCH_REQUIRE_NATIVE_PACK=1"
  : false;

async function until(what, check, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    assert.ok(Date.now() < deadline, `等待超时：${what}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function appliedMigrations(database) {
  if (!existsSync(database)) return [];
  let db;
  try {
    db = new DatabaseSync(database, { readOnly: true });
    return db.prepare("SELECT name FROM schema_migrations ORDER BY name").all().map((row) => row.name);
  } catch {
    return []; // 程序还在建库
  } finally {
    db?.close();
  }
}

test("原生包：布局、校验清单和随包文件", { skip }, () => {
  assert.ok(existsSync(program), `缺少 ${path.relative(root, program)}，请先运行 npm run pack:native`);
  assert.deepEqual(
    readdirSync(NATIVE_DIR).sort(),
    [BUILD_INFO, CHECKSUMS, NOTICES, GUIDE, "resources", `workbench${EXE}`, `workbench-mcp${EXE}`].sort(),
  );
  const resources = path.join(NATIVE_DIR, "resources");
  assert.deepEqual(readdirSync(resources).sort(), ["kaoyan-bridge.py", "kaoyan_verify.py", "migrations", "web"]);
  assert.deepEqual(readdirSync(path.join(resources, "migrations")).sort(), migrations);
  assert.ok(existsSync(path.join(resources, "web", "index.html")));
  assert.ok(existsSync(path.join(resources, "web", "pdfjs")));
  const assets = readdirSync(path.join(resources, "web", "assets"));
  assert.ok(assets.some((name) => /^KaTeX_.*\.woff2$/i.test(name)), "应保留 KaTeX .woff2 字体");
  assert.deepEqual(assets.filter((name) => /^KaTeX_.*\.(?:ttf|woff)$/i.test(name)), []);

  assert.equal(readFileSync(path.join(NATIVE_DIR, CHECKSUMS), "utf8"), checksumsOf(NATIVE_DIR), "校验清单应与程序目录一致");
  assert.ok(packIsCurrent(NATIVE_DIR), "包应来自当前提交");
  const info = readBuildInfo(NATIVE_DIR);
  assert.equal(info.version, JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version);
  assert.equal(info.platform, process.platform);
  assert.equal(info.databaseMigration, migrations.at(-1));
  assert.ok(!("electron" in info));

  const guide = readFileSync(path.join(root, "docs", "TRIAL-GUIDE.md"), "utf8").replaceAll(path.basename(WIN_ZIP), path.basename(NATIVE_ZIP));
  assert.equal(readFileSync(path.join(NATIVE_DIR, GUIDE), "utf8"), guide, "说明里的压缩包名应是这个版本的");

  const notices = readFileSync(path.join(NATIVE_DIR, NOTICES), "utf8");
  for (const name of ["Rust 标准库", "- wry ", "- serde ", "- react ", "- pdfjs-dist ", "Apache License"]) {
    assert.ok(notices.includes(name), `${NOTICES} 缺少 ${name}`);
  }
  assert.ok(!notices.includes("包内没有许可文件"), "每个包都应带许可原文");
  if (process.platform === "win32") {
    for (const text of ["Copyright (C) Microsoft Corporation", "Boost Software License", "Bill Avery"]) {
      assert.ok(notices.includes(text), `${NOTICES} 缺少 ${text}`);
    }
  }
});

test("原生包：不带用户数据、测试入口和构建机器上的路径", { skip }, () => {
  const files = listFiles(NATIVE_DIR);
  assert.deepEqual(files.filter((rel) => /\.(?:sqlite|db|log)(?:-|$)|(?:^|\/)(?:node_modules|__pycache__)\//.test(rel)), []);
  const local = [root, os.homedir()].flatMap((dir) => [dir, dir.replaceAll("\\", "/")]);
  for (const rel of files) {
    const bytes = readFileSync(path.join(NATIVE_DIR, rel));
    for (const mark of ["x-workbench-test", "usr_test_", "WORKBENCH_TEST_DESK"]) assert.ok(!bytes.includes(mark), `${rel} 含有测试入口 ${mark}`);
    for (const dir of local) assert.ok(!bytes.includes(dir), `${rel} 含有本机路径 ${dir}`);
  }
});

/** 图标文件里每个尺寸的图像。 */
function iconImages(ico) {
  return Array.from({ length: ico.readUInt16LE(4) }, (_, index) => {
    const entry = 6 + index * 16;
    const start = ico.readUInt32LE(entry + 12);
    return ico.subarray(start, start + ico.readUInt32LE(entry + 8));
  });
}

test("原生包：Windows 程序带名称、版本和图标", { skip: skip || (process.platform !== "win32" && "只有 Windows 程序有这些属性") }, () => {
  const quoted = program.replaceAll("'", "''");
  const shown = powershell(`Out-Ascii ((Get-Item -LiteralPath '${quoted}').VersionInfo | Select-Object ProductName, FileDescription, ProductVersion)`);
  assert.deepEqual(shown, { ProductName: "学习工作台", FileDescription: "学习工作台", ProductVersion: readBuildInfo(NATIVE_DIR).version });
  const exe = readFileSync(program);
  const images = iconImages(readFileSync(path.join(root, "rust", "app", "icon.ico")));
  assert.ok(images.length > 0);
  assert.ok(images.every((image) => exe.includes(image)), "程序应带上 icon.ico 里的每个尺寸");
});

test("原生包：助手程序能应答", { skip }, () => {
  const request = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } } };
  const reply = execFileSync(mcpProgram, { input: `${JSON.stringify(request)}\n`, encoding: "utf8", timeout: 30_000 });
  assert.equal(JSON.parse(reply).result.protocolVersion, "2025-06-18");
});

test("原生包：空目录首次启动建库，第二次启动直接退出", { skip }, async () => {
  const userData = await mkdtemp(path.join(realTmpdir(), "workbench-native-"));
  const args = [`--user-data-dir=${userData}`];
  const env = { ...process.env, WORKBENCH_DISABLE_EXTERNAL_OPEN: "1" };
  const first = spawn(program, args, { env, stdio: "inherit" });
  try {
    await until("建好资料库", () => {
      assert.equal(first.exitCode, null, "程序提前退出");
      return appliedMigrations(path.join(userData, "workbench.sqlite")).length === migrations.length;
    });
    assert.deepEqual(appliedMigrations(path.join(userData, "workbench.sqlite")), migrations);
    // 浏览器组件是单独的进程，起来了说明窗口建成了。
    await until("浏览器组件启动", () => collectProcessTree(first.pid).length > 1);
    assert.deepEqual(queryListeningPortsForPids(collectProcessTree(first.pid)).listeningLines, [], "程序不应监听端口");

    const second = spawnSync(program, args, { env, stdio: "inherit", timeout: 30_000 });
    assert.equal(second.status, 0);
    assert.equal(first.exitCode, null, "第一份应继续运行");
    const log = path.join(userData, "workbench-recovery.log");
    assert.ok(!existsSync(log) || !readFileSync(log, "utf8").includes('"status":"failed"'), "启动过程记录了失败");
    assert.equal(readFileSync(path.join(NATIVE_DIR, CHECKSUMS), "utf8"), checksumsOf(NATIVE_DIR), "运行后程序目录不应有变化");
  } finally {
    await stopProcessTree(first, () => collectProcessTree(first.pid));
    await rm(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("原生包：Windows 便携 zip 和摘要", { skip: skip || (process.platform !== "win32" && "只在 Windows 上生成") }, () => {
  assert.equal(readFileSync(`${NATIVE_ZIP}.sha256`, "utf8"), `${sha256File(NATIVE_ZIP)}  ${path.basename(NATIVE_ZIP)}\n`);
  const names = JSON.parse(execFileSync(
    resolvePythonBin(),
    ["-B", "-c", "import json, sys, zipfile; print(json.dumps(zipfile.ZipFile(sys.argv[1]).namelist()))", NATIVE_ZIP],
    { encoding: "utf8", env: { ...process.env, PYTHONUTF8: "1" } },
  ));
  const top = `workbench-native-${readBuildInfo(NATIVE_DIR).version}-win32-x64/`;
  assert.deepEqual(names.sort(), listFiles(NATIVE_DIR).map((rel) => top + rel).sort());
});

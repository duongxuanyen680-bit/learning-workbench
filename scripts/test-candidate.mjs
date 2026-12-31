// 把便携 zip 解压到含中文和空格的路径，核对校验清单，再对解压出的 workbench.exe 运行桌面用例。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { CHECKSUMS, checksumsOf, readBuildInfo, sha256File, sourceInfo, WIN_ZIP } from "./pack-info.mjs";
import { realTmpdir } from "./test-helpers.mjs";
import { root } from "./repo.mjs";

// 需要固定测试日期的四个套件（kaoyan、kaoyan-write-ui、m2、m3）不在此列。
// 便携包会忽略测试时钟，它们只能对开发构建运行。
const SUITES = [
  "desktop-acceptance", "desktop-agent", "desktop-backup", "desktop-data-dir", "desktop-fixes-regression", "desktop-html",
  "desktop-kaoyan-actions", "desktop-kaoyan-study-flow", "desktop-kaoyan-ui", "desktop-mirror", "desktop-shell",
].map((name) => `test/${name}.test.mjs`).concat("test/candidate/trial.test.mjs");

if (process.platform !== "win32") {
  console.error("test:candidate 只验证 Windows 便携包，请在 Windows 上运行。");
  process.exit(1);
}

const hosted = process.env.GITHUB_ACTIONS === "true" && process.env.WB_RUNNER_KIND === "github-hosted";
if (hosted) SUITES.push("test/candidate/volume/real-disk.test.mjs");
else console.log("未验证：真实磁盘写满和掉盘只在 GitHub 托管的 Windows 机器上运行。");

assert.ok(existsSync(WIN_ZIP), "缺少便携 zip，请先运行 npm run pack:win");
const digest = sha256File(WIN_ZIP);
assert.equal(readFileSync(WIN_ZIP + ".sha256", "utf8"), `${digest}  ${path.basename(WIN_ZIP)}\n`);

const temp = await mkdtemp(path.join(realTmpdir(), "workbench-candidate-"));
let status = 1;
try {
  const target = path.join(temp, "学习 工作台 试用");
  // 从 PowerShell 7 启动时会继承其模块路径，使 Windows PowerShell 加载不兼容的解压模块。
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "psmodulepath"));
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; Expand-Archive -LiteralPath $env:WB_ZIP -DestinationPath $env:WB_OUT"],
  { env: { ...env, WB_ZIP: WIN_ZIP, WB_OUT: target }, stdio: "inherit" });
  const tops = readdirSync(target);
  assert.equal(tops.length, 1, "zip 应只有一个顶层目录");
  const app = path.join(target, tops[0]);
  const checksums = readFileSync(path.join(app, CHECKSUMS), "utf8");
  assert.equal(checksumsOf(app), checksums, "解压后的文件与校验清单不一致");

  const info = readBuildInfo(app);
  const source = sourceInfo();
  assert.equal(info.commit, source.commit, "便携包不是由当前提交生成");
  assert.equal(info.dirty, false, "便携包由未提交的改动生成，不能作为候选包");
  assert.equal(source.dirty, false, "工作树有未提交的改动");
  console.log(`候选包 ${tops[0]}，提交 ${info.commit}\nSHA-256 ${digest}\n解压到 ${app}`);

  const result = spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...SUITES], {
    cwd: root, stdio: "inherit", env: { ...process.env, WORKBENCH_PACKAGED_APP: path.join(app, "workbench.exe") },
  });
  status = result.status ?? 1;
  assert.equal(checksumsOf(app), checksums, "运行后程序目录发生变化");
} finally {
  await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
process.exitCode = status;

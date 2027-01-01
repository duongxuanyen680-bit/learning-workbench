#!/usr/bin/env node
/** 打包原生桌面程序。只打本机平台，产物在 dist-pack/workbench-native-<平台>-x64/。 */
import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { dirSize, mb, requirePath, slimKatexFonts, writePackDocs, writePortableZip } from "./pack-common.mjs";
import { NATIVE_DIR, NATIVE_ZIP, NOTICES } from "./pack-info.mjs";
import { thirdPartyNotices } from "./pack-notices.mjs";
import { MIGRATIONS_DIR, root } from "./repo.mjs";

const RUST_DIR = path.join(root, "rust");
const EXE = process.platform === "win32" ? ".exe" : "";
/** 编译出的名字和包里的名字。 */
const BINARIES = [["learning-workbench", "workbench"], ["workbench-mcp", "workbench-mcp"]];

function parseArgs(argv) {
  const options = { platform: process.platform, out: "dist-pack" };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!["--platform", "--out"].includes(key) || value === undefined) {
      throw new Error(`用法：node scripts/pack-native.mjs [--platform linux|win32] [--out dist-pack]（无法识别 ${key}）`);
    }
    options[key.slice(2)] = value;
  }
  if (!["linux", "win32"].includes(process.platform) || process.arch !== "x64") {
    throw new Error(`原生包只能在 x64 的 Linux 或 Windows 上构建，本机是 ${process.platform} ${process.arch}`);
  }
  if (options.platform !== process.platform) {
    throw new Error(`原生包不做交叉编译：本机是 ${process.platform}，${options.platform} 包要在那个平台上构建。`);
  }
  return options;
}

const output = (program, args) => execFileSync(program, args, { cwd: RUST_DIR, encoding: "utf8" });

/** 编译两个程序，返回产物目录。 */
function build() {
  // panic 信息会带源码路径，改写掉，程序里不留构建机器上的目录。
  const cargoHome = process.env.CARGO_HOME ?? path.join(os.homedir(), ".cargo");
  const flags = process.env.CARGO_ENCODED_RUSTFLAGS?.split("\x1f") ?? process.env.RUSTFLAGS?.split(" ").filter(Boolean) ?? [];
  flags.push(`--remap-path-prefix=${cargoHome}=cargo`, `--remap-path-prefix=${root}=workbench`);
  // 便携版不能指望对方装过 VC 运行库。
  if (process.platform === "win32") flags.push("-Ctarget-feature=+crt-static");
  execFileSync("cargo", [
    "build", "--release", "--locked", "-p", "workbench-app", "-p", "workbench-desktop",
    ...BINARIES.flatMap(([name]) => ["--bin", name]),
  ], { cwd: RUST_DIR, stdio: "inherit", env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f") } });
  const metadata = JSON.parse(output("cargo", ["metadata", "--no-deps", "--format-version", "1", "--locked"]));
  return path.join(metadata.target_directory, "release");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const webDist = path.join(root, "apps", "web", "dist");
  requirePath(path.join(webDist, "index.html"), "前端构建产物");
  const built = build();

  const outDir = path.resolve(root, options.out);
  const appDir = path.join(outDir, path.basename(NATIVE_DIR));
  const resources = path.join(appDir, "resources");
  await rm(appDir, { recursive: true, force: true });
  await mkdir(resources, { recursive: true });
  for (const [from, to] of BINARIES) await cp(path.join(built, from + EXE), path.join(appDir, to + EXE));
  await cp(webDist, path.join(resources, "web"), { recursive: true });
  await slimKatexFonts(path.join(resources, "web"));
  await cp(MIGRATIONS_DIR, path.join(resources, "migrations"), { recursive: true });
  for (const name of ["kaoyan-bridge.py", "kaoyan_verify.py"]) {
    await cp(path.join(root, "apps", "desktop", "src", name), path.join(resources, name));
  }
  const notices = thirdPartyNotices(/^host: (\S+)$/m.exec(output("rustc", ["-vV"]))[1]);
  await writeFile(path.join(appDir, NOTICES), notices.text);
  const { version } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const info = await writePackDocs(appDir, version, { platform: process.platform, arch: process.arch }, path.basename(NATIVE_ZIP));

  console.log(`提交：${info.commit}${info.dirty ? "（工作树有未提交改动，不能作为候选包）" : ""}`);
  console.log(`应用目录：${appDir}（${mb(await dirSize(appDir))}）`);
  for (const [, name] of BINARIES) console.log(`  ${name + EXE}：${mb((await stat(path.join(appDir, name + EXE))).size)}`);
  console.log(`没带许可文件的包：${notices.missing.join("、") || "无"}`);
  if (process.platform === "win32") {
    await writePortableZip(appDir, path.join(outDir, path.basename(NATIVE_ZIP)), `workbench-native-${version}-win32-x64`, info.commitDate);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

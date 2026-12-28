import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packager } from "@electron/packager";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP_NAME = "workbench";
const PLATFORMS = new Set(["linux", "win32"]);

function parseArgs(argv) {
  const options = { platform: process.platform === "win32" ? "win32" : "linux", arch: "x64", out: "dist-pack" };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!["--platform", "--arch", "--out"].includes(key) || value === undefined) {
      throw new Error(`用法：node scripts/pack-desktop.mjs [--platform linux|win32] [--arch x64] [--out dist-pack]（无法识别 ${key}）`);
    }
    options[key.slice(2)] = value;
  }
  if (!PLATFORMS.has(options.platform)) throw new Error(`不支持的平台：${options.platform}（仅 linux、win32）`);
  if (options.arch !== "x64") throw new Error(`不支持的架构：${options.arch}（仅 x64）`);
  return options;
}

function requirePath(target, hint) {
  if (!existsSync(target)) throw new Error(`缺少 ${path.relative(repoRoot, target)}，请先运行 npm run build（${hint}）`);
}

const KEEP_LOCALES = new Set(["zh-CN.pak", "en-US.pak"]);
const KATEX_LEGACY_FONT_RE = /^KaTeX_.*\.(?:ttf|woff)$/i;
const KATEX_LEGACY_SRC_RE = /,\s*url\([^)]*KaTeX_[^)]*\.(?:woff|ttf)\)\s*format\(["']?(?:woff|truetype)["']?\)/gi;

async function slimKatexFonts(webDir) {
  const assetsDir = path.join(webDir, "assets");
  if (!existsSync(assetsDir)) return;
  for (const entry of await readdir(assetsDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(assetsDir, entry.name);
    if (KATEX_LEGACY_FONT_RE.test(entry.name)) {
      await rm(full, { force: true });
    } else if (entry.name.endsWith(".css")) {
      const css = await readFile(full, "utf8");
      const trimmed = css.replace(KATEX_LEGACY_SRC_RE, "");
      if (trimmed !== css) {
        await writeFile(full, trimmed, "utf8");
      }
    }
  }
}

async function slimLocales(appDir) {
  const localesDir = path.join(appDir, "locales");
  if (!existsSync(localesDir)) return;
  for (const entry of await readdir(localesDir, { withFileTypes: true })) {
    if (entry.isFile() && !KEEP_LOCALES.has(entry.name)) {
      await rm(path.join(localesDir, entry.name), { force: true });
    }
  }
}

/** 组装 resources/app 的内容：只放程序与静态资源，不放 node_modules、Python、kaoyan-skills 或任何用户数据。 */
async function stageApp(stageDir) {
  const desktopDist = path.join(repoRoot, "apps", "desktop", "dist");
  const webDist = path.join(repoRoot, "apps", "web", "dist");
  const migrations = path.join(repoRoot, "worker", "migrations");
  for (const name of ["main.mjs", "preload.cjs", "kaoyan-bridge.py", "kaoyan_verify.py"]) requirePath(path.join(desktopDist, name), "桌面构建产物");
  requirePath(path.join(webDist, "index.html"), "前端构建产物");
  requirePath(path.join(migrations, "0001_init.sql"), "数据库迁移");

  await mkdir(path.join(stageDir, "dist"), { recursive: true });
  for (const name of ["main.mjs", "preload.cjs", "kaoyan-bridge.py", "kaoyan_verify.py"]) {
    await cp(path.join(desktopDist, name), path.join(stageDir, "dist", name));
  }
  await cp(webDist, path.join(stageDir, "web"), { recursive: true });
  await slimKatexFonts(path.join(stageDir, "web"));
  await cp(migrations, path.join(stageDir, "migrations"), { recursive: true });

  const rootManifest = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
  const manifest = { name: APP_NAME, version: rootManifest.version, private: true, type: "module", main: "dist/main.mjs" };
  await writeFile(path.join(stageDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

function makePortableZip(appDir, zipBase) {
  const python = process.platform === "win32" ? "python" : "python3";
  const result = spawnSync(python, ["-B", "-c", "import shutil, sys; shutil.make_archive(sys.argv[1], 'zip', sys.argv[2])", zipBase, appDir], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" },
    stdio: "inherit",
  });
  if (result.status !== 0) throw new Error(`生成便携 zip 失败（${python} 退出码 ${result.status}）`);
  return `${zipBase}.zip`;
}

async function dirSize(dir) {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? await dirSize(full) : (await stat(full)).size;
  }
  return total;
}

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(repoRoot, options.out);
  const desktopManifest = JSON.parse(await readFile(path.join(repoRoot, "apps", "desktop", "package.json"), "utf8"));
  const stageDir = await mkdtemp(path.join(os.tmpdir(), "workbench-pack-stage-"));
  try {
    await stageApp(stageDir);
    const [appDir] = await packager({
      dir: stageDir,
      out: outDir,
      platform: options.platform,
      arch: options.arch,
      name: APP_NAME,
      executableName: APP_NAME,
      electronVersion: desktopManifest.devDependencies.electron,
      asar: false,
      prune: false,
      overwrite: true,
    });
    // packager 会从 package.json 删掉 private，这里按 M3 计划的最小清单补回。
    const manifestPath = path.join(appDir, "resources", "app", "package.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    await writeFile(manifestPath, `${JSON.stringify({ ...manifest, private: true }, null, 2)}\n`);
    await slimLocales(appDir);
    console.log(`应用目录：${appDir}（${mb(await dirSize(appDir))}）`);
    if (options.platform === "win32") {
      const zipPath = makePortableZip(appDir, path.join(outDir, `${APP_NAME}-win32-${options.arch}-portable`));
      console.log(`便携 zip：${zipPath}（${mb((await stat(zipPath)).size)}）`);
      if (process.platform !== "win32") {
        console.log("WINDOWS_RUNTIME_NOT_EXECUTED：win32-x64 产物只在本非 Windows 环境做结构校验，未在 Windows 上运行。");
      }
    }
  } finally {
    await rm(stageDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

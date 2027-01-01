/** Electron 包和原生包共用的打包步骤。 */
import { spawnSync } from "node:child_process";
import { cp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { BUILD_INFO, CHECKSUMS, GUIDE, WIN_ZIP, checksumsOf, sha256File, sourceInfo } from "./pack-info.mjs";
import { MIGRATIONS_DIR, root } from "./repo.mjs";

export function requirePath(target, hint) {
  if (!existsSync(target)) throw new Error(`缺少 ${path.relative(root, target)}，请先运行 npm run build（${hint}）`);
}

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

/** 把构建好的前端拷进包里再瘦身。dist 是链接时拷内容，瘦身不会改到原目录。 */
export async function stageWeb(webDir) {
  await cp(path.join(root, "apps", "web", "dist"), webDir, { recursive: true, dereference: true });
  await slimKatexFonts(webDir);
}

// 顶层目录带版本，时间戳固定为提交时间，条目按名称排序。
const ZIP_SCRIPT = `
import os, sys, zipfile
out, src, top, stamp = sys.argv[1:]
date = tuple(int(part) for part in stamp.split(","))
names = sorted(os.path.relpath(os.path.join(base, name), src).replace(os.sep, "/") for base, _, files in os.walk(src) for name in files)
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
    for name in names:
        info = zipfile.ZipInfo(top + "/" + name, date)
        info.compress_type = zipfile.ZIP_DEFLATED
        info.create_system = 0
        with open(os.path.join(src, name), "rb") as handle:
            archive.writestr(info, handle.read(), compresslevel=9)
`;

/** 写便携 zip 和它的 .sha256。 */
export async function writePortableZip(appDir, zipPath, top, commitDate) {
  const python = process.platform === "win32" ? "python" : "python3";
  const date = new Date(commitDate);
  const stamp = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()].join(",");
  const result = spawnSync(python, ["-B", "-c", ZIP_SCRIPT, zipPath, appDir, top, stamp], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" },
    stdio: "inherit",
  });
  if (result.status !== 0) throw new Error(`生成便携 zip 失败（${python} 退出码 ${result.status}）`);
  const digest = sha256File(zipPath);
  await writeFile(zipPath + ".sha256", `${digest}  ${path.basename(zipPath)}\n`);
  console.log(`便携 zip：${zipPath}（${mb((await stat(zipPath)).size)}）`);
  console.log(`SHA-256：${digest}`);
}

/**
 * 写入提交信息、随包说明和校验清单。说明用 .txt，双击即可打开。
 * `target` 是写进 BUILD-INFO 的平台信息，`zipName` 是说明里让用户核对的文件名。
 */
export async function writePackDocs(appDir, version, target, zipName = path.basename(WIN_ZIP)) {
  const source = sourceInfo();
  const migrations = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
  const info = { name: "learning-workbench", version, ...source, ...target, databaseMigration: migrations.at(-1) };
  await writeFile(path.join(appDir, BUILD_INFO), `${JSON.stringify(info, null, 2)}\n`);
  const guide = await readFile(path.join(root, "docs", "TRIAL-GUIDE.md"), "utf8");
  await writeFile(path.join(appDir, GUIDE), guide.replaceAll(path.basename(WIN_ZIP), zipName));
  await writeFile(path.join(appDir, CHECKSUMS), checksumsOf(appDir));
  return info;
}

export async function dirSize(dir) {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? await dirSize(full) : (await stat(full)).size;
  }
  return total;
}

export const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

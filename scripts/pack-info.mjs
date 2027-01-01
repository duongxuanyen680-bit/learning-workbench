import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { root } from "./repo.mjs";

/** 打包产物的位置。 */
export const PACK_ROOT = path.join(root, "dist-pack");
export const LINUX_DIR = path.join(PACK_ROOT, "workbench-linux-x64");
export const WIN_DIR = path.join(PACK_ROOT, "workbench-win32-x64");
export const WIN_ZIP = path.join(PACK_ROOT, "workbench-win32-x64-portable.zip");

export const NATIVE_DIR = path.join(PACK_ROOT, `workbench-native-${process.platform}-x64`);
export const NATIVE_ZIP = path.join(PACK_ROOT, "workbench-native-win32-x64-portable.zip");

export const BUILD_INFO = "BUILD-INFO.json";
export const CHECKSUMS = "SHA256SUMS.txt";
export const GUIDE = "使用前必读.txt";
export const NOTICES = "THIRD-PARTY-NOTICES.txt";

function git(...args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

/** 只记录可由提交推出的内容，同一提交重复构建得到相同文件。 */
export function sourceInfo() {
  return {
    commit: git("rev-parse", "HEAD"),
    commitDate: git("show", "-s", "--format=%cI", "HEAD"),
    dirty: git("status", "--porcelain") !== "",
  };
}

export function listFiles(dir, prefix = "") {
  return readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix + entry.name;
    return entry.isDirectory() ? listFiles(dir, rel + "/") : [rel];
  });
}

export function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** 校验清单覆盖除自身外的全部文件，格式与 sha256sum 相同。 */
export function checksumsOf(dir) {
  return listFiles(dir)
    .filter((rel) => rel !== CHECKSUMS)
    .sort()
    .map((rel) => `${sha256File(path.join(dir, rel))}  ${rel}\n`)
    .join("");
}

export function readBuildInfo(dir) {
  return JSON.parse(readFileSync(path.join(dir, BUILD_INFO), "utf8"));
}

/** 现有产物是否来自当前提交，避免拿旧包冒充候选包。 */
export function packIsCurrent(dir) {
  return existsSync(path.join(dir, BUILD_INFO)) && existsSync(path.join(dir, CHECKSUMS)) &&
    readBuildInfo(dir).commit === git("rev-parse", "HEAD");
}

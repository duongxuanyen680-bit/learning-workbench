import { constants } from "node:fs";
import { access, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

export const DESKTOP_SETTINGS_FILE = "desktop-settings.json";

export interface DataDirState {
  dataDir: string;
  configured: boolean;
}

export function settingsFilePath(userDataDir: string): string {
  return resolve(userDataDir, DESKTOP_SETTINGS_FILE);
}

async function usableDirectory(candidate: string): Promise<string | null> {
  try {
    const real = await realpath(candidate);
    const info = await stat(real);
    if (!info.isDirectory()) {
      return null;
    }
    await access(real, constants.R_OK | constants.W_OK | constants.X_OK);
    return real;
  } catch {
    return null;
  }
}

/** 边界校验：必须是非空绝对路径，且指向当前可读写的已存在目录。通过时返回 realpath。 */
export async function validateDataDir(candidate: unknown): Promise<string | null> {
  if (typeof candidate !== "string" || candidate.trim() === "" || !isAbsolute(candidate)) {
    return null;
  }
  return usableDirectory(resolve(candidate));
}

function parseSettings(text: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || !("dataDir" in parsed)) {
      return undefined;
    }
    return parsed.dataDir;
  } catch {
    return undefined;
  }
}

/** 读取持久指针。文件缺失、损坏或指向不可用目录时回落到默认 userData，并视为未配置。 */
export async function readDataDir(userDataDir: string): Promise<DataDirState> {
  const fallback = resolve(userDataDir);
  let text: string;
  try {
    text = await readFile(settingsFilePath(userDataDir), "utf8");
  } catch {
    return { dataDir: fallback, configured: false };
  }
  const valid = await validateDataDir(parseSettings(text));
  if (valid === null) {
    return { dataDir: fallback, configured: false };
  }
  return { dataDir: valid, configured: true };
}

/** 原子写入指针：同目录临时文件写完并 fsync 后 rename 覆盖。 */
export async function writeDataDir(userDataDir: string, dataDir: string): Promise<void> {
  await mkdir(userDataDir, { recursive: true });
  const target = settingsFilePath(userDataDir);
  const temp = `${target}.${process.pid}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify({ dataDir }, null, 2)}\n`, { encoding: "utf8", flush: true });
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

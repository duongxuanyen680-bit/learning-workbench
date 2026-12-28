import { randomUUID } from "node:crypto";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { isExecutableCandidate } from "./kaoyan-actions";

export const KAOYAN_CONFIG_FILE = "kaoyan-config.json";
export const KAOYAN_BUILDER_RELATIVE = join("skills", "kaoyan-dashboard", "scripts", "dashboard_core", "builder.py");

export interface KaoyanConfig {
  profilePath: string;
  skillsRoot: string;
  pythonPath?: string;
}

export interface KaoyanInspect {
  workspace: string;
  as_of: string;
  enabled_subjects: string[];
  subject_status: Record<string, string>;
  counts: Record<string, number>;
  weekly_sheets: number;
  quality_warnings: string[];
  input_hash: string;
}

export type KaoyanStatus =
  | { state: "unconfigured" }
  | { state: "python-missing"; message: string }
  | { state: "error"; message: string }
  | { state: "ready"; inspect: KaoyanInspect; binding: import("./kaoyan-bridge").WorkspaceInfo };

/** 读盘结果：文件不存在是 unconfigured，文件损坏或路径失效是 invalid。 */
export type KaoyanConfigLoad =
  | { kind: "unconfigured" }
  | { kind: "invalid"; message: string }
  | { kind: "configured"; config: KaoyanConfig };

export function kaoyanConfigPath(dataDir: string): string {
  return resolve(dataDir, KAOYAN_CONFIG_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** 边界校验：两条路径都必须是绝对路径，profile 是已存在文件，skillsRoot 是含 dashboard_core/builder.py 的已存在目录。 */
export async function validateKaoyanConfig(input: unknown): Promise<{ config: KaoyanConfig } | { message: string }> {
  if (!isRecord(input)) {
    return { message: "考研配置必须是 JSON 对象" };
  }
  const { profilePath, skillsRoot, pythonPath } = input;
  if (typeof profilePath !== "string" || !isAbsolute(profilePath)) {
    return { message: "profilePath 必须是绝对路径" };
  }
  if (typeof skillsRoot !== "string" || !isAbsolute(skillsRoot)) {
    return { message: "skillsRoot 必须是绝对路径" };
  }
  if (!(await isFile(profilePath))) {
    return { message: `profile.json 不存在或不是文件：${profilePath}` };
  }
  if (!(await isDirectory(skillsRoot))) {
    return { message: `kaoyan-skills 根目录不存在：${skillsRoot}` };
  }
  if (!(await isFile(join(skillsRoot, KAOYAN_BUILDER_RELATIVE)))) {
    return { message: `所选目录不是完整的 kaoyan-skills（缺少 ${KAOYAN_BUILDER_RELATIVE}）：${skillsRoot}` };
  }
  let resolvedPython: string | undefined;
  if (pythonPath !== undefined && pythonPath !== null) {
    if (typeof pythonPath !== "string") {
      return { message: "pythonPath 必须是字符串" };
    }
    const trimmed = pythonPath.trim();
    if (trimmed !== "") {
      if (!isAbsolute(trimmed)) {
        return { message: "pythonPath 必须是绝对路径" };
      }
      if (process.platform === "win32" && /\.(bat|cmd)$/i.test(trimmed)) {
        return { message: `Windows 下不支持直接启动 .bat 或 .cmd 包装脚本，请选择真实的 python.exe：${trimmed}` };
      }
      if (!(await isExecutableCandidate(trimmed, process.platform))) {
        return { message: `自定义 Python 不存在或不可执行：${trimmed}` };
      }
      resolvedPython = resolve(trimmed);
    }
  }
  const config: KaoyanConfig = {
    profilePath: resolve(profilePath),
    skillsRoot: resolve(skillsRoot),
    ...(resolvedPython === undefined ? {} : { pythonPath: resolvedPython }),
  };
  return { config };
}

export async function readKaoyanConfig(dataDir: string): Promise<KaoyanConfigLoad> {
  let text: string;
  try {
    text = await readFile(kaoyanConfigPath(dataDir), "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return { kind: "unconfigured" };
    }
    return { kind: "invalid", message: `无法读取 ${KAOYAN_CONFIG_FILE}：${String(error)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "invalid", message: `${KAOYAN_CONFIG_FILE} 不是合法 JSON` };
  }
  const valid = await validateKaoyanConfig(parsed);
  if ("message" in valid) {
    return { kind: "invalid", message: valid.message };
  }
  return { kind: "configured", config: valid.config };
}

/** 原子写入：同目录临时文件写完并落盘后 rename 覆盖。 */
export async function writeKaoyanConfig(dataDir: string, config: KaoyanConfig): Promise<void> {
  const target = kaoyanConfigPath(dataDir);
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", flush: true });
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function clearKaoyanConfig(dataDir: string): Promise<void> {
  await rm(kaoyanConfigPath(dataDir), { force: true });
}

/** 当前数据目录的考研配置。切换数据目录时调用 load 换成新目录的文件。 */
export class KaoyanConfigStore {
  private dataDir = "";
  private loaded: KaoyanConfigLoad = { kind: "unconfigured" };

  get currentDataDir(): string {
    return this.dataDir;
  }

  get state(): KaoyanConfigLoad {
    return this.loaded;
  }

  async load(dataDir: string): Promise<void> {
    this.dataDir = resolve(dataDir);
    this.loaded = await readKaoyanConfig(this.dataDir);
  }

  /** 校验通过才写入；失败返回原因，不改动已保存配置。 */
  async save(input: unknown): Promise<{ ok: true; config: KaoyanConfig } | { ok: false; message: string }> {
    const valid = await validateKaoyanConfig(input);
    if ("message" in valid) {
      return { ok: false, message: valid.message };
    }
    await writeKaoyanConfig(this.dataDir, valid.config);
    this.loaded = { kind: "configured", config: valid.config };
    return { ok: true, config: valid.config };
  }

  async clear(): Promise<void> {
    await clearKaoyanConfig(this.dataDir);
    this.loaded = { kind: "unconfigured" };
  }
}

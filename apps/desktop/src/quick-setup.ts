import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { writeAtomic } from "@workbench/local-runtime/workspace-files";
import { KaoyanBridge } from "./kaoyan-bridge";
import { KAOYAN_BUILDER_RELATIVE, kaoyanConfigPath, validateKaoyanConfig, type KaoyanConfig } from "./kaoyan-config";
import type { SuggestedPaths } from "./mcp-channel";
import type { KaoyanService } from "./kaoyan-api";

export interface SearchLocations {
  dataDir: string;
  home: string;
  documents: string;
  appDir: string;
  env: NodeJS.ProcessEnv;
}

export type Connection = "connected" | "existing" | "missing-profile" | "missing-skills" |
  "ambiguous" | "invalid" | "python-missing" | "cancelled" | "pending" | "failed";

type Discovery = { config: KaoyanConfig } | { state: Connection };

async function candidates(paths: string[], marker = "") {
  const results = new Set<string>();
  for (const path of new Set(paths)) {
    if (!isAbsolute(path)) continue;
    try {
      const canonical = await realpath(path);
      if ((await stat(join(canonical, marker))).isFile()) results.add(canonical);
    } catch {
      // 常用位置可以不存在。
    }
  }
  return [...results];
}

function expandHome(value: string, home: string) {
  return /^~[\\/]/.test(value) ? join(home, value.slice(2)) : value;
}

// 只查固定位置，发现阶段不加载任何 Python 代码。显式路径失效时不能悄悄连接另一份台账。
export async function discoverKaoyan({ dataDir, home, documents, appDir, env }: SearchLocations): Promise<Discovery> {
  const roots = [dataDir, dirname(dataDir), home, documents, appDir, dirname(appDir)];
  let profile = env.KAOYAN_PROFILE?.trim();
  if (!profile) {
    const custom = env.KAOYAN_PROFILE_POINTER?.trim();
    const pointer = custom ? expandHome(custom, home) : join(home, ".config", "kaoyan-skills", "active-profile.json");
    if (!isAbsolute(pointer)) return { state: "invalid" };
    try {
      const info = await stat(pointer);
      if (!info.isFile() || info.size > 64 * 1024) return { state: "invalid" };
      const parsed = JSON.parse((await readFile(pointer, "utf8")).replace(/^\uFEFF/, ""));
      if (typeof parsed?.profile_path !== "string" || !parsed.profile_path.trim()) return { state: "invalid" };
      profile = parsed.profile_path;
    } catch (error) {
      if (custom || (error as NodeJS.ErrnoException).code !== "ENOENT") return { state: "invalid" };
    }
  }
  const profiles = await candidates(profile ? [expandHome(profile, home)] : [
    join(dataDir, "profile.json"),
    ...roots.flatMap((base) => ["my-kaoyan-data", "kaoyan-data"].map((folder) => join(base, folder, "profile.json"))),
  ]);
  if (!profiles.length) return { state: profile ? "invalid" : "missing-profile" };
  if (profiles.length > 1) return { state: "ambiguous" };

  const repo = env.KAOYAN_SKILLS_REPO?.trim();
  const skills = await candidates(repo ? [expandHome(repo, home)] : [
    ...[...roots, dirname(dirname(profiles[0]))].map((dir) => join(dir, "kaoyan-skills")),
    join(home, "kaoyan-skills-main"),
    ...[".codex", ".agents", ".claude"].map((name) => join(home, name)),
  ], KAOYAN_BUILDER_RELATIVE);
  if (!skills.length) return { state: "missing-skills" };
  if (skills.length > 1) return { state: "ambiguous" };
  const valid = await validateKaoyanConfig({ profilePath: profiles[0], skillsRoot: skills[0] });
  return "config" in valid ? valid : { state: "invalid" };
}

// 调用者持有工作区切换队列。已有连接（包括已核验的写回会话）一律保留。
export async function connectKaoyan(
  service: KaoyanService, locations: SearchLocations, restorePending: boolean,
  confirm: (config: KaoyanConfig) => Promise<boolean>,
  suggestion?: SuggestedPaths,
): Promise<Connection> {
  if (restorePending) return "pending";
  if (service.config.state.kind === "invalid") return "invalid";
  const { dataDir } = locations;
  try {
    await lstat(join(dataDir, "kaoyan-pending.json"));
    return "pending";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "failed";
  }
  if (service.config.state.kind === "configured") {
    const current = await service.status();
    if (current.state === "ready") return "existing";
    return current.state === "python-missing" ? "python-missing" : "invalid";
  }
  // 对 Agent 建议的路径，用户确认之前不探测文件是否存在。
  const found = suggestion ? { config: suggestion } : await discoverKaoyan(locations);
  if ("state" in found) return found.state;
  if (!await confirm(found.config)) return "cancelled";
  if (suggestion) {
    const valid = await validateKaoyanConfig(suggestion);
    if ("message" in valid || relative(suggestion.profilePath, await realpath(suggestion.profilePath)) ||
        relative(suggestion.skillsRoot, await realpath(suggestion.skillsRoot))) return "invalid";
  }
  const preview = new KaoyanBridge();
  try {
    const result = await preview.request("inspect", found.config);
    if (result.state !== "ok") return result.state === "python-missing" ? "python-missing" : "invalid";
    if (relative(found.config.profilePath, await realpath(result.workspace.profile))) return "invalid";
  } finally {
    await preview.close();
  }
  // 即使核对期间另一个程序创建了配置，也不覆盖它。
  if (!await writeAtomic(kaoyanConfigPath(dataDir), JSON.stringify(found.config, null, 2) + "\n")) return "failed";
  await service.reload(dataDir);
  return "connected";
}

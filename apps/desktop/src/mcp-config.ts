import { lstat, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse, stringify } from "smol-toml";
import { writeAtomic } from "@workbench/local-runtime/workspace-files";

export function mcpCommand(executable: string, dist: string, userData: string) {
  return {
    command: executable,
    args: [join(dist, "mcp.cjs"), join(userData, "agent-access.json")],
    env: { ELECTRON_RUN_AS_NODE: "1" },
  };
}

type Command = ReturnType<typeof mcpCommand>;
const blockStart = "# >>> learning-workbench MCP";
const blockEnd = "# <<< learning-workbench MCP";

function section(command: Command) {
  return blockStart + "\n" + stringify({ mcp_servers: { learning_workbench: command } }).trim() + "\n" + blockEnd;
}

function entry(source: string) {
  const servers = parse(source.replace(/^\uFEFF/, "")).mcp_servers as Record<string, unknown> | undefined;
  return servers?.learning_workbench;
}

// 只替换程序生成且未被用户编辑过的片段，保留其他服务器、注释和未知字段。
export function editCodex(source: string, command: Command, remove: boolean): string {
  const existing = entry(source) as Command | undefined;
  let next: string;
  if (existing !== undefined) {
    if (!remove && isDeepStrictEqual(existing, entry(section(command)))) return source;
    const prior = typeof existing.command === "string" && Array.isArray(existing.args) &&
      existing.args[1] === command.args[1] && typeof existing.args[0] === "string"
      ? section(mcpCommand(existing.command, dirname(existing.args[0]), dirname(command.args[1]))) : "";
    const original = prior && (source.includes(prior) ? prior : prior.replaceAll("\n", "\r\n"));
    if (!original || !source.includes(original) || source.indexOf(original) !== source.lastIndexOf(original) ||
        !isDeepStrictEqual(existing, entry(original))) {
      throw new Error("已存在自定义的 learning_workbench 配置，未覆盖。请在 Codex 中检查。");
    }
    next = source.replace(original, () => remove ? "" : section(command));
  } else {
    if (remove) return source;
    next = source + (source && !source.endsWith("\n") ? "\n" : "") + section(command) + "\n";
  }
  if (!isDeepStrictEqual(entry(next), remove ? undefined : entry(section(command)))) throw new Error("无法确认 Codex 配置");
  return next;
}

export async function updateCodex(file: string, command: Command, remove = false) {
  let original: string | undefined;
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 * 1024) throw new Error("配置文件类型异常");
    original = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const next = editCodex(original ?? "", command, remove);
  if (next === (original ?? "")) return;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const check = original === undefined ? undefined : async () => {
    const info = await lstat(file);
    return info.isFile() && info.nlink === 1 && (await readFile(file, "utf8")) === original;
  };
  if (!await writeAtomic(file, next, check)) throw new Error("配置已被修改，请重新连接");
}

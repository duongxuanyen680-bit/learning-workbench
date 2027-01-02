// 用 TypeScript 实现按 Windows 的路径规则生成 desktop/src/assistant/cases_windows.json，供 Rust 单元测试核对。
// 输入取自 cases.json，先跑过 assistant.mjs。用法：node rust/cases/assistant-windows.mjs
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { root } from "../../scripts/repo.mjs";

const folder = path.join(root, "rust/desktop/src/assistant");
const linux = JSON.parse(await readFile(path.join(folder, "cases.json"), "utf8"));
const { editCodex, mcpCommand, parseSuggestion } = await loadAsWindows();

const files = [
  "/opt/学习工作台/workbench", "/opt/学习工作台/dist/mcp.cjs", "/opt/学习工作台/dist/other.cjs",
  "/home/u/应用 数据/agent-access.json", "/new/workbench", "/new/dist/mcp.cjs",
];
const native = (file) => (file.startsWith("/") ? "C:" + file.replaceAll("/", "\\") : file);
const nativeSource = (source) => files.reduce((text, file) => text.replaceAll(JSON.stringify(file), JSON.stringify(native(file))), source);

const codex = linux.codex.map(({ source, command, remove }) => edit(nativeSource(source), mapValues(command, native), remove));
const installed = mcpCommand(native(files[0]), "C:\\opt\\学习工作台\\dist", "C:\\home\\u\\应用 数据");
const moved = { command: native(files[4]), script: native(files[5]), grant: native(files[3]) };
for (const script of ["C:/opt/学习工作台/dist/mcp.cjs", "C:\\opt\\\\dist\\mcp.cjs", "\\opt\\dist\\mcp.cjs", "c:\\opt\\dist\\mcp.cjs"]) {
  const source = editCodex("", installed, false).replace(JSON.stringify(installed.args[0]), JSON.stringify(script));
  codex.push(edit(source, moved, false), edit(source, moved, true));
}

// 单斜杠开头的路径带上盘符；`//host` 和相对路径不变。
const local = (file) => (typeof file === "string" && /^\/(?![\\/])/.test(file) ? "C:" + file : file);
const suggestions = linux.suggestions.map(({ name, args }) =>
  suggest(name, args && typeof args === "object" && !Array.isArray(args) ? mapValues(args, local) : args));
for (const profilePath of [
  "C:\\a\\profile.json", "c:/a\\.\\b/../profile.json", "C:profile.json", "\\a\\profile.json", "/a/profile.json", "C:\\a:b\\profile.json",
  "C:\\a\\profile.json:x", "\\\\?\\C:\\a\\profile.json", "1:\\a\\profile.json", "C:\\a\\profile.json\\",
]) {
  suggestions.push(suggest("workbench_setup", { profilePath, skillsRoot: "D:\\x\\kaoyan-skills" }));
}

await writeFile(path.join(folder, "cases_windows.json"), JSON.stringify({ codex, suggestions }) + "\n");

function mapValues(object, change) {
  return Object.fromEntries(Object.entries(object).map(([key, value]) => [key, change(value)]));
}

function edit(source, command, remove) {
  const target = { command: command.command, args: [command.script, command.grant], env: { ELECTRON_RUN_AS_NODE: "1" } };
  try {
    return { source, command, remove, next: editCodex(source, target, remove) };
  } catch (error) {
    return { source, command, remove, error: error.message.startsWith("已存在") ? "custom" : "unconfirmed" };
  }
}

function suggest(name, args) {
  const parsed = parseSuggestion(name, args);
  return { name, args, result: parsed === false ? false : parsed ?? null };
}

/** 把 node:path 换成 path.win32，并让 process.platform 等于 win32。 */
async function loadAsWindows() {
  const dir = await mkdtemp(path.join(tmpdir(), "workbench-assistant-cases-"));
  const outfile = path.join(dir, "assistant.cjs");
  const sources = ["mcp-config", "mcp-channel"].map((name) => `export * from "./${name}.ts";`).join("\n");
  const winPath = {
    name: "win-path",
    setup(hooks) {
      hooks.onResolve({ filter: /^node:path$/ }, () => ({ path: "win32", namespace: "win-path" }));
      hooks.onLoad({ filter: /.*/, namespace: "win-path" }, () => ({ contents: `module.exports = require("path").win32;` }));
    },
  };
  await build({
    stdin: { contents: sources, resolveDir: path.join(root, "apps/desktop/src"), loader: "ts" },
    outfile, bundle: true, platform: "node", format: "cjs", logLevel: "error", external: ["electron"],
    define: { "process.platform": '"win32"' }, plugins: [winPath],
  });
  try {
    return createRequire(import.meta.url)(outfile);
  } finally {
    await rm(dir, { recursive: true });
  }
}

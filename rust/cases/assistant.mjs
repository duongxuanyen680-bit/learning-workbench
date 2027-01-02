// 用 TypeScript 实现生成 desktop/src/assistant/cases.json，供 Rust 单元测试核对。用法：node rust/cases/assistant.mjs
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { loadSource, root } from "../../scripts/repo.mjs";

const { editCodex, mcpCommand } = await loadSource("apps/desktop/src/mcp-config.ts");
const { parseSuggestion } = await loadSource("apps/desktop/src/mcp-channel.ts");

const userData = "/home/u/应用 数据";
const codex = [];
for (const executable of ["/opt/学习工作台/workbench", "C:\\学习 工作台\\a \"q\"\t\u007f\u0001😀.exe"]) {
  const command = mcpCommand(executable, "/opt/学习工作台/dist", userData);
  const moved = mcpCommand("/new/workbench", "/new/dist", userData);
  const added = editCodex("", command, false);
  const block = added.trimEnd();
  const sources = [
    "", "a = 1", "# 注释\n[mcp_servers.other]\ncommand = \"other\"\n", "\ufeff[x]\r\ny = 2\r\n",
    added, "# 前\n" + added + "\n[z]\n", added.replaceAll("\n", "\r\n"), block, added + added,
    added.replace("args =", "# 保留\nargs ="), added.replace("ELECTRON_RUN_AS_NODE = \"1\"", "ELECTRON_RUN_AS_NODE = \"0\""),
    added + "extra = 1\n", added + "[mcp_servers.learning_workbench.other]\n", added.replace("mcp.cjs", "other.cjs"),
    "[mcp_servers.learning_workbench]\ncommand = \"manual\"\n", "mcp_servers = 3\n", "mcp_servers = {}\n",
    "[broken", "[mcp_servers]\nlearning_workbench = 5\n",
    "text = \"\"\"\n" + block + "\n\"\"\"\n",
  ];
  for (const source of sources) {
    for (const [to, remove] of [[command, false], [moved, false], [command, true]]) {
      let next;
      let error;
      try {
        next = editCodex(source, to, remove);
      } catch (thrown) {
        error = thrown.message.startsWith("已存在") ? "custom" : "unconfirmed";
      }
      codex.push({ source, command: { command: to.command, script: to.args[0], grant: to.args[1] }, remove, next, error });
    }
  }
}

const pair = (profilePath, skillsRoot) => ({ profilePath, skillsRoot });
const suggestions = [
  {}, null, [], 5, "x", { a: 1 }, { profilePath: "/a/profile.json" }, { ...pair("/a/profile.json", "/x/.codex"), extra: 1 },
  pair("/a/profile.json", "/x/kaoyan-skills"), pair("/a/./b/../profile.json", "/x//kaoyan-skills-main///"),
  pair("/profile.json", "/.agents"), pair("/a/profile.json/", "/x/.claude"), pair("/a/profile.json/.", "/x/.claude"),
  pair("/a/Profile.json", "/x/.claude"), pair("a/profile.json", "/x/.codex"), pair("//h/profile.json", "/x/.codex"),
  pair("\\\\h\\profile.json", "/x/.codex"), pair("/a/profile.json", "/x/kaoyan-skills-old"), pair("/a/profile.json", "/x/.codex/.."),
  pair("/a\u2028/profile.json", "/x/.codex"), pair("/a\u2066/profile.json", "/x/.codex"), pair("/a\u0085/profile.json", "/x/.codex"),
  pair("/" + "长".repeat(1010) + "/profile.json", "/x/.codex"), pair("/" + "😀".repeat(510) + "/profile.json", "/x/.codex"),
  pair(1, "/x/.codex"), pair("/a/profile.json", null),
].flatMap((args) => ["workbench_setup", "workbench_status"].map((name) => {
  const parsed = parseSuggestion(name, args);
  return { name, args, result: parsed === false ? false : parsed ?? null };
}));

await writeFile(path.join(root, "rust/desktop/src/assistant/cases.json"), JSON.stringify({ codex, suggestions }) + "\n");

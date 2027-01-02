// 用 TypeScript 实现生成 desktop/src/bin/mcp_cases.json，供 Rust 单元测试核对。用法：node rust/cases/mcp.mjs
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { build } from "esbuild";
import { root } from "../../scripts/repo.mjs";

await record();

async function record() {
  const dir = await mkdtemp(path.join(tmpdir(), "workbench-mcp-cases-"));
  const bundle = path.join(dir, "mcp.cjs");
  await build({ entryPoints: [path.join(root, "apps/desktop/src/mcp.ts")], outfile: bundle, bundle: true, platform: "node", format: "cjs", logLevel: "error" });
  const server = spawn(process.execPath, [bundle, path.join(dir, "missing.json")], { stdio: ["pipe", "pipe", "inherit"] });
  const replies = createInterface({ input: server.stdout })[Symbol.asyncIterator]();

  const request = (id, method, params) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
  const initialize = (id, protocolVersion) =>
    request(id, "initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "case", version: "1" } });
  const call = (id, name, args) => request(id, "tools/call", { name, arguments: args });
  const pair = { profilePath: "/tmp/a/profile.json", skillsRoot: "/tmp/kaoyan-skills" };
  const inputs = [
    initialize(1, "2025-06-18"),
    initialize(2, "2025-11-25"),
    initialize(3, "2025-03-26"),
    initialize(4, "2024-11-05"),
    initialize(5, "2024-10-07"),
    initialize(6, "1999-01-01"),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 99 } }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/whatever" }),
    request(7, "ping"),
    request("八", "ping", {}),
    request(9, "tools/list"),
    request(10, "tools/list", { cursor: "x" }),
    call(11, "workbench_status"),
    call(12, "workbench_setup", {}),
    call(13, "workbench_setup", pair),
    call(14, "workbench_setup", { ...pair, pythonPath: "/usr/bin/python3" }),
    call(15, "workbench_setup", { profilePath: pair.profilePath }),
    call(16, "workbench_status", pair),
    call(17, "workbench_status", {}),
    call(18, "workbench_setup", { ...pair, skillsRoot: "//server/kaoyan-skills" }),
    call(19, "nope"),
    call(20, "toString", {}),
    call(40, "workbench_status", null),
    call(41, "workbench_status", []),
    call(42, "workbench_status", "x"),
    call(43, 5, {}),
    request(44, "tools/call", {}),
    request(45, "tools/call"),
    request(46, "initialize", {}),
    request(47, "ping", 5),
    request(48, "tools/list", null),
    request(49, "initialize", { protocolVersion: "2025-06-18", capabilities: {} }),
    request(50, "ping") + "\r",
    JSON.stringify({ jsonrpc: "2.0", id: 51, method: "ping", extra: 1 }),
    JSON.stringify({ jsonrpc: "2.0", id: 52, method: 5 }),
    request(21, "resources/list"),
    request(22, "prompts/list", {}),
    request(23, "logging/setLevel", { level: "info" }),
    "",
    "not json",
    "[]",
    JSON.stringify({ id: 24, method: "ping" }),
    JSON.stringify({ jsonrpc: "1.0", id: 25, method: "ping" }),
    JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" }),
    JSON.stringify({ jsonrpc: "2.0", id: 1.5, method: "ping" }),
    JSON.stringify({ jsonrpc: "2.0", id: 26, result: {} }),
    JSON.stringify({ jsonrpc: "2.0", id: 27 }),
  ];

  // 每行后面跟一个带标记的 ping，收到它之前的输出都算这一行的回答。
  const cases = [];
  for (const [index, input] of inputs.entries()) {
    const marker = "marker-" + index;
    server.stdin.write(input + "\n");
    await new Promise((resolve) => setTimeout(resolve, 60));
    server.stdin.write(request(marker, "ping") + "\n");
    const output = [];
    for (;;) {
      const reply = JSON.parse((await replies.next()).value);
      if (reply.id === marker) break;
      output.push(reply);
    }
    cases.push({ input, output });
  }
  server.stdin.end();
  await writeFile(path.join(root, "rust/desktop/src/bin/mcp_cases.json"), JSON.stringify(cases, null, 1) + "\n");
  await rm(dir, { recursive: true, force: true });
}

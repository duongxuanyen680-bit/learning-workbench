#!/usr/bin/env node
/**
 * 把接口测试跑在 Rust 服务上。先在 rust/ 里运行 cargo build -p workbench-server。
 * 用法：node scripts/test-rust-api.mjs [名字...]，不给名字就跑全部。
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { root } from "./repo.mjs";

const program = process.platform === "win32" ? "workbench-server.exe" : "workbench-server";
const server = path.join(root, "rust", "target", "debug", program);
if (!existsSync(server)) {
  console.error(`缺少 ${path.relative(root, server)}，请先在 rust/ 里运行 cargo build -p workbench-server`);
  process.exit(1);
}
const names = process.argv.slice(2);
const files = names.length ? names.map((name) => `test/api/${name}.test.mjs`) : ["test/api/*.test.mjs"];
const result = spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...files], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, WORKBENCH_RUST_SERVER: server },
});
process.exit(result.status ?? 1);

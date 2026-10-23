import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "worker", "dist");
const banned = [
  "x-workbench-test-user",
  "x-workbench-test-workspace",
  "usr_test_a",
  "usr_test_b",
  "test-identity",
  "test-main",
  "x-workbench-test-now",
];

function walk(dir, files = []) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      walk(full, files);
    } else {
      files.push(full);
    }
  }
  return files;
}

test("生产构建产物里没有测试身份注入口", () => {
  execFileSync("npm", ["run", "build", "-w", "@workbench/worker"], {
    cwd: root,
    env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" },
    stdio: "pipe",
  });
  const files = walk(dist);
  assert.ok(files.some((file) => file.endsWith(".js")));
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const token of banned) {
      assert.equal(text.includes(token), false, `${path.relative(root, file)} contains ${token}`);
    }
  }
});

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const prodEntry = path.join(root, "packages", "local-runtime", "src", "prod-handler.ts");
const banned = [
  "x-workbench-test-user",
  "x-workbench-test-workspace",
  "usr_test_a",
  "usr_test_b",
  "test-identity",
  "test-main",
  "x-workbench-test-now",
];

const workspaceEntries = {
  "@workbench/dal": "packages/dal/src/index.ts",
  "@workbench/domain": "packages/domain/src/index.ts",
  "@workbench/modules": "packages/modules/registry.ts",
};

// 运行时 import / export ... from；`import type` / `export type` 编译后会被擦除，不计入。
const importPattern = /\b(?:import|export)\s+(type\s+)?(?:[^;'"]*?\s+from\s+)?["']([^"']+)["']/g;

function resolveSpecifier(fromFile, specifier) {
  if (specifier.startsWith(".")) {
    const base = path.resolve(path.dirname(fromFile), specifier);
    for (const candidate of [base, `${base}.ts`, path.join(base, "index.ts")]) {
      if (existsSync(candidate) && /\.tsx?$/.test(candidate)) {
        return candidate;
      }
    }
    throw new Error(`cannot resolve ${specifier} from ${path.relative(root, fromFile)}`);
  }
  const entry = workspaceEntries[specifier];
  return entry ? path.join(root, entry) : null;
}

function productionGraph(entry) {
  const seen = new Set();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) {
      continue;
    }
    seen.add(file);
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(importPattern)) {
      if (match[1]) {
        continue;
      }
      const resolved = resolveSpecifier(file, match[2]);
      if (resolved) {
        queue.push(resolved);
      }
    }
  }
  return [...seen];
}

test("生产入口及其引用文件里没有测试身份注入口", () => {
  const files = productionGraph(prodEntry);
  assert.ok(files.includes(path.join(root, "worker", "src", "handler.ts")));
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const token of banned) {
      assert.equal(text.includes(token), false, `${path.relative(root, file)} contains ${token}`);
    }
  }
});

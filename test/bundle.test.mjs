import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { root, runtimeGraph } from "./helpers/sources.mjs";

const banned = [
  "x-workbench-test-user",
  "x-workbench-test-workspace",
  "usr_test_a",
  "usr_test_b",
  "test-identity",
  "test-main",
  "x-workbench-test-now",
];

test("生产入口及其引用文件里没有测试身份注入口", () => {
  const files = runtimeGraph("packages/local-runtime/src/prod-handler.ts");
  assert.ok(files.includes(path.join(root, "worker", "src", "handler.ts")));
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const token of banned) {
      assert.equal(text.includes(token), false, `${path.relative(root, file)} contains ${token}`);
    }
  }
});

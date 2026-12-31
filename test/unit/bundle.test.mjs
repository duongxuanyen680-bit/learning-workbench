import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { root } from "../../scripts/repo.mjs";
import { runtimeGraph } from "../helpers/sources.mjs";

const banned = [
  "x-workbench-test-user",
  "x-workbench-test-workspace",
  "usr_test_a",
  "usr_test_b",
  "x-workbench-test-now",
];

test("桌面主进程及其引用文件里没有测试处理器和测试身份", () => {
  const files = runtimeGraph("apps/desktop/src/main.ts");
  assert.ok(files.includes(path.join(root, "worker", "src", "handler.ts")));
  for (const file of files) {
    const name = path.relative(root, file).replaceAll(path.sep, "/");
    assert.equal(name.includes("/testing/"), false, `正式包引用了 ${name}`);
    const text = readFileSync(file, "utf8");
    for (const token of banned) {
      assert.equal(text.includes(token), false, `${name} contains ${token}`);
    }
  }
});

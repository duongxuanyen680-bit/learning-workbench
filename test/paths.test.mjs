import assert from "node:assert/strict";
import { register } from "node:module";
import { join } from "node:path";
import { test } from "node:test";

register("../scripts/load-ts.mjs", import.meta.url);
const { isInside, relativePathFromUrl } = await import("../packages/local-runtime/src/paths.ts");

test("目录本身和下级都算在内，上级、同级和同名前缀不算", () => {
  const root = join("/data", "workspace");
  for (const inside of [root, join(root, "a"), join(root, "a", "b"), join(root, "..笔记"), join(root, "...")]) {
    assert.equal(isInside(root, inside), true, inside);
  }
  for (const outside of ["/data", "/", "/data/other", `${root}-old`, join(root, "..", "x")]) {
    assert.equal(isInside(root, outside), false, outside);
  }
});

test("网址路径只解码一次，能跳出目录的写法全部拒绝", () => {
  assert.equal(relativePathFromUrl("/"), "index.html");
  assert.equal(relativePathFromUrl("/a/%E7%AC%94%E8%AE%B0.html"), "a/笔记.html");
  assert.equal(relativePathFromUrl("/a/%252e%252e/b"), "a/%2e%2e/b");
  for (const path of [
    "/../a", "/a/../../b", "/%2e%2e/a", "/a%2f..%2fb", "/./a", "/a//b", "/a/", "//a",
    "/a\\b", "/%5c%5cserver", "/a%00.html", "/C:/Windows", "/a.html%3Asecret", "/%E0%A4%A",
  ]) {
    assert.equal(relativePathFromUrl(path), null, path);
  }
});

import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function walk(dir, files = []) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (entry === "node_modules" || entry === "dist") {
      continue;
    }
    if (statSync(full).isDirectory()) {
      walk(full, files);
    } else if (full.endsWith(".ts") || full.endsWith(".tsx")) {
      files.push(full);
    }
  }
  return files;
}

test("模块包不依赖数据层，SQL 只留在数据层和测试入口", () => {
  const manifest = JSON.parse(readFileSync(path.join(root, "packages", "modules", "package.json"), "utf8"));
  const deps = { ...manifest.dependencies, ...manifest.devDependencies };
  assert.equal(deps["@workbench/dal"], undefined);
  assert.equal(deps.wrangler, undefined);

  const allowed = new Set([
    path.join(root, "packages", "dal", "src", "index.ts"),
    path.join(root, "packages", "dal", "src", "pages.ts"),
    path.join(root, "worker", "src", "test-identity.ts"),
    path.join(root, "packages", "local-runtime", "src", "sqlite-d1.ts"),
    path.join(root, "packages", "local-runtime", "src", "migrate.ts"),
  ]);
  const files = [
    ...walk(path.join(root, "packages")),
    ...walk(path.join(root, "worker", "src")),
    ...walk(path.join(root, "apps")),
  ];
  for (const file of files) {
    if (allowed.has(file)) {
      continue;
    }
    assert.equal(readFileSync(file, "utf8").includes(".prepare("), false, path.relative(root, file));
  }
});

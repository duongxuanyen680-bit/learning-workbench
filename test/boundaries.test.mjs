import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function walk(dir, exts = [".ts", ".tsx"], files = []) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (entry === "node_modules" || entry === "dist") {
      continue;
    }
    if (statSync(full).isDirectory()) {
      walk(full, exts, files);
    } else if (exts.some((ext) => full.endsWith(ext))) {
      files.push(full);
    }
  }
  return files;
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function importSpecifiers(source) {
  const clean = stripComments(source);
  const specs = [];
  const pattern = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  for (const match of clean.matchAll(pattern)) {
    specs.push(match[1]);
  }
  return specs;
}

function resolveRelative(fromFile, spec, known) {
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ];
  if (spec.endsWith(".js")) {
    const stem = base.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  }
  for (const candidate of candidates) {
    if (known.has(candidate)) {
      return candidate;
    }
  }
  return null;
}

function rel(file) {
  return path.relative(root, file).replaceAll("\\", "/");
}

function sourceFiles() {
  return [
    ...walk(path.join(root, "packages", "domain", "src")),
    ...walk(path.join(root, "packages", "dal", "src")),
    ...walk(path.join(root, "packages", "modules")),
    ...walk(path.join(root, "worker", "src")),
    ...walk(path.join(root, "apps", "web", "src")),
  ];
}

test("模块包不依赖数据层，SQL 只留在数据层和测试入口", () => {
  const manifest = JSON.parse(readFileSync(path.join(root, "packages", "modules", "package.json"), "utf8"));
  const deps = { ...manifest.dependencies, ...manifest.devDependencies };
  assert.equal(deps["@workbench/dal"], undefined);
  assert.equal(deps.wrangler, undefined);

  const dalDir = path.join(root, "packages", "dal", "src");
  const dalSql = path.join(dalDir, "sql.ts");
  const testIdentity = path.join(root, "worker", "src", "test-identity.ts");
  const files = [
    ...walk(path.join(root, "packages")),
    ...walk(path.join(root, "worker", "src")),
    ...walk(path.join(root, "apps")),
  ];
  for (const file of files) {
    const isDalImpl = path.dirname(file) === dalDir && file.endsWith(".ts") && file !== dalSql;
    if (isDalImpl || file === testIdentity) {
      continue;
    }
    assert.equal(readFileSync(file, "utf8").includes(".prepare("), false, rel(file));
  }
});

test("源码目录不存在静态相对导入环", () => {
  const files = sourceFiles();
  const known = new Set(files);
  const graph = new Map();
  for (const file of files) {
    const edges = [];
    for (const spec of importSpecifiers(readFileSync(file, "utf8"))) {
      if (!spec.startsWith(".")) {
        continue;
      }
      const target = resolveRelative(file, spec, known);
      if (target) {
        edges.push(target);
      }
    }
    graph.set(file, edges);
  }

  const state = new Map();
  const stack = [];
  const cycles = [];

  function visit(node) {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const nextState = state.get(next) ?? 0;
      if (nextState === 1) {
        const start = stack.indexOf(next);
        cycles.push([...stack.slice(start), next].map(rel).join(" -> "));
      } else if (nextState === 0) {
        visit(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  }

  for (const file of files) {
    if ((state.get(file) ?? 0) === 0) {
      visit(file);
    }
  }
  assert.deepEqual(cycles, []);
});

test("包层级方向正确，生产 Worker 不引用测试入口", () => {
  const files = sourceFiles();
  const known = new Set(files);
  const rules = [
    { prefix: "packages/domain/src/", forbidPkg: ["@workbench/dal", "@workbench/modules"], forbidRel: ["packages/dal/", "packages/modules/", "worker/", "apps/"] },
    { prefix: "packages/dal/src/", forbidPkg: ["@workbench/modules"], forbidRel: ["packages/modules/", "worker/", "apps/"] },
    { prefix: "packages/modules/", forbidPkg: ["@workbench/dal"], forbidRel: ["packages/dal/", "worker/", "apps/"] },
    { prefix: "worker/src/", forbidPkg: [], forbidRel: ["apps/"] },
    { prefix: "apps/web/src/", forbidPkg: ["@workbench/dal", "@workbench/modules"], forbidRel: ["packages/dal/", "packages/modules/", "worker/"] },
  ];

  for (const file of files) {
    const relative = rel(file);
    const rule = rules.find((entry) => relative.startsWith(entry.prefix));
    if (!rule) {
      continue;
    }
    for (const spec of importSpecifiers(readFileSync(file, "utf8"))) {
      for (const pkg of rule.forbidPkg) {
        assert.equal(spec === pkg || spec.startsWith(`${pkg}/`), false, `${relative} imports ${spec}`);
      }
      if (spec.startsWith(".")) {
        const resolved = rel(path.resolve(path.dirname(file), spec));
        for (const forbidden of rule.forbidRel) {
          assert.equal(resolved.startsWith(forbidden), false, `${relative} imports ${resolved}`);
        }
      }
    }
  }

  const prodEntry = path.join(root, "worker", "src", "prod.ts");
  const forbiddenProd = new Set([
    path.join(root, "worker", "src", "test-main.ts"),
    path.join(root, "worker", "src", "test-identity.ts"),
  ]);
  const seen = new Set();
  const queue = [prodEntry];
  while (queue.length > 0) {
    const current = queue.pop();
    if (!current || seen.has(current)) {
      continue;
    }
    seen.add(current);
    assert.equal(forbiddenProd.has(current), false, `prod.ts reaches ${rel(current)}`);
    for (const spec of importSpecifiers(readFileSync(current, "utf8"))) {
      if (!spec.startsWith(".")) {
        continue;
      }
      const target = resolveRelative(current, spec, known);
      if (target) {
        queue.push(target);
      }
    }
  }
});

test("前端网络请求只经由 api.ts", () => {
  const apiFile = path.join(root, "apps", "web", "src", "api.ts");
  for (const file of walk(path.join(root, "apps", "web", "src"))) {
    if (file === apiFile) {
      continue;
    }
    const clean = stripComments(readFileSync(file, "utf8"));
    assert.equal(/\bfetch\s*\(/.test(clean), false, rel(file));
  }
});

test("Worker、DAL、前端与领域常量保持单一权威实现", () => {
  const workerHttp = path.join(root, "worker", "src", "http.ts");
  const workerHttpDefs = /\bfunction\s+(missing|dispositionHeader|markdownDisposition|contentDisposition|readBoundedBytes|readBoundedText|readBoundedJson)\b/;
  for (const file of walk(path.join(root, "worker", "src"), [".ts"])) {
    if (file === workerHttp) {
      continue;
    }
    assert.equal(workerHttpDefs.test(stripComments(readFileSync(file, "utf8"))), false, rel(file));
  }

  const dalSql = path.join(root, "packages", "dal", "src", "sql.ts");
  const dalDefs = /\bfunction\s+(encodeCursor|decodeCursor|resolvePage|asText|asInt|takenRows|slicePage|chunks)\b/;
  for (const file of walk(path.join(root, "packages", "dal", "src"), [".ts"])) {
    if (file === dalSql) {
      continue;
    }
    assert.equal(dalDefs.test(stripComments(readFileSync(file, "utf8"))), false, rel(file));
  }

  const modalFile = path.join(root, "apps", "web", "src", "modal.tsx");
  for (const file of walk(path.join(root, "apps", "web", "src"))) {
    if (file === modalFile) {
      continue;
    }
    assert.equal(/\bfunction\s+Modal\s*\(/.test(stripComments(readFileSync(file, "utf8"))), false, rel(file));
  }

  const domainPrefix = "packages/domain/src/";
  const domainConstDefs = /\b(?:const|let|var)\s+(PROPERTY_TYPES|VIEW_TYPES|ROLLUP_FNS|SUBJECT_COLOR_KEYS|MANUAL_SWATCHES)\b/;
  for (const file of sourceFiles()) {
    if (rel(file).startsWith(domainPrefix)) {
      continue;
    }
    assert.equal(domainConstDefs.test(stripComments(readFileSync(file, "utf8"))), false, rel(file));
  }
});

test("脚本与测试不硬编码 POSIX wrangler 路径", () => {
  assert.equal(existsSync(path.join(root, "scripts", "cli-bin.mjs")), true);
  const self = path.join(root, "test", "boundaries.test.mjs");
  const pattern = /["']node_modules["']\s*,\s*["']\.bin["']\s*,\s*["']wrangler["']/;
  for (const file of [...walk(path.join(root, "scripts"), [".mjs", ".cjs", ".js"]), ...walk(path.join(root, "test"), [".mjs", ".cjs", ".js"])]) {
    if (file === self) {
      continue;
    }
    assert.equal(pattern.test(readFileSync(file, "utf8")), false, rel(file));
  }
});

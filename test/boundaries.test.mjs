import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { AUDIT_HEADER, checkAuditTrail, mergeAuditShards, validateAuditText } from "../scripts/audit-trail.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function walk(dir, exts = [".ts", ".tsx"], files = []) {
  if (!existsSync(dir)) {
    return files;
  }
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

function parseSource(filePath, sourceText) {
  const kind = filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, kind);
}

function collectImports(sf) {
  const specs = [];
  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      specs.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specs.push(node.moduleSpecifier.text);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      specs.push(node.argument.literal.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specs.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return specs;
}

function hasPrepareCall(sf) {
  let found = false;
  function visit(node) {
    if (found) {
      return;
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "prepare"
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return found;
}

function hasFetchCall(sf) {
  let found = false;
  function visit(node) {
    if (found) {
      return;
    }
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (ts.isIdentifier(expr) && expr.text === "fetch") {
        found = true;
        return;
      }
      if (
        ts.isPropertyAccessExpression(expr) &&
        expr.name.text === "fetch" &&
        ts.isIdentifier(expr.expression) &&
        (expr.expression.text === "globalThis" || expr.expression.text === "window" || expr.expression.text === "self")
      ) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return found;
}

function collectFunctionDefs(sf) {
  const names = new Set();
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name) {
      names.add(node.name.text);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return names;
}

function collectVariableNames(sf) {
  const names = new Set();
  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      names.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return names;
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
    ...walk(path.join(root, "packages", "local-runtime", "src")),
    ...walk(path.join(root, "worker", "src")),
    ...walk(path.join(root, "apps", "web", "src")),
    ...walk(path.join(root, "apps", "desktop", "src")),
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
    const sf = parseSource(file, readFileSync(file, "utf8"));
    assert.equal(hasPrepareCall(sf), false, rel(file));
  }
});

test("源码目录不存在静态相对导入环", () => {
  const files = sourceFiles();
  const known = new Set(files);
  const graph = new Map();
  for (const file of files) {
    const sf = parseSource(file, readFileSync(file, "utf8"));
    const edges = [];
    for (const spec of collectImports(sf)) {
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
    { prefix: "packages/domain/src/", forbidPkg: ["@workbench/dal", "@workbench/modules"], forbidRel: ["packages/dal/", "packages/modules/", "packages/local-runtime/", "worker/", "apps/"] },
    { prefix: "packages/dal/src/", forbidPkg: ["@workbench/modules"], forbidRel: ["packages/modules/", "worker/", "apps/"] },
    { prefix: "packages/modules/", forbidPkg: ["@workbench/dal"], forbidRel: ["packages/dal/", "worker/", "apps/"] },
    { prefix: "packages/local-runtime/src/", forbidPkg: [], forbidRel: ["apps/"] },
    { prefix: "worker/src/", forbidPkg: [], forbidRel: ["apps/"] },
    { prefix: "apps/web/src/", forbidPkg: ["@workbench/dal", "@workbench/modules"], forbidRel: ["packages/dal/", "packages/modules/", "packages/local-runtime/", "worker/", "apps/desktop/"] },
    { prefix: "apps/desktop/src/", forbidPkg: [], forbidRel: ["apps/web/"] },
  ];

  for (const file of files) {
    const relative = rel(file);
    const rule = rules.find((entry) => relative.startsWith(entry.prefix));
    if (!rule) {
      continue;
    }
    const sf = parseSource(file, readFileSync(file, "utf8"));
    for (const spec of collectImports(sf)) {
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
  if (!existsSync(prodEntry)) {
    return;
  }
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
    const sf = parseSource(current, readFileSync(current, "utf8"));
    for (const spec of collectImports(sf)) {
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
    const sf = parseSource(file, readFileSync(file, "utf8"));
    assert.equal(hasFetchCall(sf), false, rel(file));
  }
});

test("Worker、DAL、前端与领域常量保持单一权威实现", () => {
  const workerHttp = path.join(root, "worker", "src", "http.ts");
  const workerHttpNames = new Set([
    "missing",
    "dispositionHeader",
    "markdownDisposition",
    "contentDisposition",
    "readBoundedBytes",
    "readBoundedText",
    "readBoundedJson",
  ]);
  for (const file of walk(path.join(root, "worker", "src"), [".ts"])) {
    if (file === workerHttp) {
      continue;
    }
    const defs = collectFunctionDefs(parseSource(file, readFileSync(file, "utf8")));
    for (const name of workerHttpNames) {
      assert.equal(defs.has(name), false, `${rel(file)} redefines ${name}`);
    }
  }

  const dalSql = path.join(root, "packages", "dal", "src", "sql.ts");
  const dalNames = new Set([
    "encodeCursor",
    "decodeCursor",
    "resolvePage",
    "asText",
    "asInt",
    "takenRows",
    "slicePage",
    "chunks",
  ]);
  for (const file of walk(path.join(root, "packages", "dal", "src"), [".ts"])) {
    if (file === dalSql) {
      continue;
    }
    const defs = collectFunctionDefs(parseSource(file, readFileSync(file, "utf8")));
    for (const name of dalNames) {
      assert.equal(defs.has(name), false, `${rel(file)} redefines ${name}`);
    }
  }

  const modalFile = path.join(root, "apps", "web", "src", "modal.tsx");
  for (const file of walk(path.join(root, "apps", "web", "src"))) {
    if (file === modalFile) {
      continue;
    }
    const defs = collectFunctionDefs(parseSource(file, readFileSync(file, "utf8")));
    assert.equal(defs.has("Modal"), false, `${rel(file)} redefines Modal`);
  }

  const domainPrefix = "packages/domain/src/";
  const domainConsts = new Set([
    "PROPERTY_TYPES",
    "VIEW_TYPES",
    "ROLLUP_FNS",
    "SUBJECT_COLOR_KEYS",
    "MANUAL_SWATCHES",
  ]);
  for (const file of sourceFiles()) {
    if (rel(file).startsWith(domainPrefix)) {
      continue;
    }
    const vars = collectVariableNames(parseSource(file, readFileSync(file, "utf8")));
    for (const name of domainConsts) {
      assert.equal(vars.has(name), false, `${rel(file)} redefines ${name}`);
    }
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

test("AST 边界守卫可捕获箭头函数重复与全局 fetch，且忽略注释和字符串", () => {
  const arrowDup = parseSource("dup.ts", "const missing = () => null;");
  assert.equal(collectFunctionDefs(arrowDup).has("missing"), true);

  const fetchGlobal = parseSource("net.ts", 'globalThis.fetch("/api/x");');
  assert.equal(hasFetchCall(fetchGlobal), true);

  const fetchSafe = parseSource("safe.ts", '// fetch("/api/x")\nconst label = "fetch(\'/api/y\')";\n');
  assert.equal(hasFetchCall(fetchSafe), false);

  const dynImport = parseSource("dyn.ts", 'async function load() { return import("./secret"); }');
  assert.deepEqual(collectImports(dynImport), ["./secret"]);

  const sqlCall = parseSource("db.ts", 'const s = db.prepare("SELECT 1");');
  assert.equal(hasPrepareCall(sqlCall), true);
  assert.equal(hasPrepareCall(parseSource("safe-db.ts", 'const note = "db.prepare(1)";')), false);
});

test("决策审计日志符合六列格式且支持分片合并防注入", () => {
  assert.deepEqual(checkAuditTrail(root), []);
  assert.ok(validateAuditText("bad\theader\n", "bad.tsv").length > 0);
  assert.ok(validateAuditText(`${AUDIT_HEADER}\n2026-12-26T00:00:00Z\tp\td\tw\te\n`, "short.tsv").length > 0);
  assert.ok(
    validateAuditText(`${AUDIT_HEADER}\n2026-12-26T00:00:00Z\tp\t=HYPERLINK("x")\tw\te\tr\n`, "inj.tsv").length > 0,
  );

  const tmp = mkdtempSync(path.join(os.tmpdir(), "wb-audit-"));
  try {
    mkdirSync(path.join(tmp, ".audit"));
    writeFileSync(
      path.join(tmp, "decisions.tsv"),
      `${AUDIT_HEADER}\n2026-12-26T01:00:00Z\ta\tone\tw\te\tr\n`,
      "utf8",
    );
    writeFileSync(
      path.join(tmp, ".audit", "worker-1.tsv"),
      `${AUDIT_HEADER}\n2026-12-26T02:00:00Z\tb\ttwo\tw\te\tr\n2026-12-26T01:00:00Z\ta\tone\tw\te\tr\n`,
      "utf8",
    );
    const merged = mergeAuditShards(tmp);
    assert.deepEqual(merged, { mergedRows: 2, shardCount: 1 });
    const lines = readFileSync(path.join(tmp, "decisions.tsv"), "utf8").trim().split("\n");
    assert.equal(lines.length, 3);
    assert.equal(lines[1].startsWith("2026-12-26T01:00:00Z"), true);
    assert.equal(lines[2].startsWith("2026-12-26T02:00:00Z"), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

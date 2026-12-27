import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp as mkdtempAsync, rm as rmAsync } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startLocalWorker } from "../scripts/local-worker.mjs";
import { applyLocalMigrations } from "../scripts/local-sql.mjs";
import { runNpm } from "../scripts/test-helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const USER_A = "usr_test_a";
const USER_B = "usr_test_b";
const HEADER = "x-workbench-test-user";
const PDF = Buffer.from("%PDF-1.1\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n");
const TXT = Buffer.from("plain");
const WORD = "矿石全文";
const NAME = "notes-ore.pdf";

let persistDir;
let worker;
let previousDir;

function body(result) {
  return JSON.parse(result.text);
}

function assertError(result, status, code) {
  assert.equal(result.status, status);
  const parsed = body(result);
  assert.equal(parsed.error.code, code);
  assert.equal(typeof parsed.error.message, "string");
  assert.deepEqual(Object.keys(parsed.error).sort(), ["code", "message"]);
  assert.equal(result.text.includes(NAME), false);
  assert.equal(result.text.includes(WORD), false);
}

async function startWorker() {
  return startLocalWorker({ persistDir });
}

async function send(user, pathname, options = {}) {
  const headers = new Headers(options.headers);
  if (user) {
    headers.set(HEADER, user);
  }
  const response = await fetch(`${worker.origin}${pathname}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body,
  });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

async function upload(user, fields, bytes) {
  const created = await send(user, "/api/files", {
    method: "POST",
    body: JSON.stringify({ ...fields, byteCount: bytes.byteLength }),
  });
  assert.equal(created.status, 201, created.text);
  const posted = body(created);
  const put = await send(user, posted.uploadPath, { method: "PUT", body: bytes });
  assert.equal(put.status, 200, put.text);
  return body(put);
}

async function postText(user, id, text, contentType = "text/plain;charset=utf-8") {
  return send(user, `/api/files/${id}/text`, {
    method: "POST",
    headers: { "content-type": contentType },
    body: text,
  });
}

async function stateOf(user, id) {
  const result = await send(user, `/api/files/${id}/text`);
  assert.equal(result.status, 200, result.text);
  const parsed = body(result);
  assert.deepEqual(Object.keys(parsed).sort(), ["state"]);
  return parsed.state;
}

function fileHits(results, id) {
  return results.filter((hit) => hit.kind === "file" && hit.id === id);
}

async function searchHits(user, query) {
  const result = await send(user, `/api/search?q=${encodeURIComponent(query)}`);
  assert.equal(result.status, 200, result.text);
  return body(result).results;
}

describe("pdf text", { concurrency: false }, () => {
  before(async () => {
    previousDir = process.cwd();
    persistDir = await mkdtempAsync(path.join(tmpdir(), "workbench-pdf-text-"));
    applyLocalMigrations(persistDir);
    worker = await startWorker();
  });

  after(async () => {
    if (worker) {
      await worker.stop();
    }
    if (persistDir) {
      await rmAsync(persistDir, { recursive: true, force: true });
    }
    if (previousDir) {
      process.chdir(previousDir);
    }
  });

  test("PDF 抽文本进搜索，重复提交仍是一条，空白则改成扫描件", async () => {
    const pdf = await upload(USER_A, { name: NAME, contentType: "application/pdf", pageId: null }, PDF);
    const note = await upload(USER_A, { name: "notes.txt", contentType: "text/plain", pageId: null }, TXT);
    assert.deepEqual(Object.keys(pdf).sort(), ["byteCount", "contentType", "createdAt", "id", "name", "pageId", "status", "updatedAt"]);
    assert.equal(await stateOf(USER_A, pdf.id), "pending");
    assert.equal(await stateOf(USER_A, note.id), "none");

    const reserved = await send(USER_A, "/api/files", {
      method: "POST",
      body: JSON.stringify({ name: "later.pdf", contentType: "application/pdf", byteCount: PDF.byteLength, pageId: null }),
    });
    assert.equal(reserved.status, 201, reserved.text);
    assertError(await send(USER_A, `/api/files/${body(reserved).id}/text`), 404, "NOT_FOUND");

    const rejected = await postText(USER_A, note.id, WORD);
    assertError(rejected, 400, "VALIDATION_ERROR");
    assert.equal(await stateOf(USER_A, note.id), "none");

    const badJson = await postText(USER_A, pdf.id, JSON.stringify({ failed: false }), "application/json");
    assertError(badJson, 400, "VALIDATION_ERROR");
    assert.equal(await stateOf(USER_A, pdf.id), "pending");

    const saved = await postText(USER_A, pdf.id, WORD);
    assert.equal(saved.status, 200, saved.text);
    assert.equal(await stateOf(USER_A, pdf.id), "done");
    const found = fileHits(await searchHits(USER_A, WORD), pdf.id);
    assert.equal(found.length, 1);
    assert.equal(found[0].title.includes(WORD), true);
    assert.equal(found[0].title.includes(NAME), true);
    const byName = fileHits(await searchHits(USER_A, NAME), pdf.id);
    assert.equal(byName.length, 1);

    const again = await postText(USER_A, pdf.id, WORD);
    assert.equal(again.status, 200, again.text);
    assert.equal(fileHits(await searchHits(USER_A, WORD), pdf.id).length, 1);

    const tooBig = await postText(USER_A, pdf.id, "a".repeat(1_000_001));
    assertError(tooBig, 400, "VALIDATION_ERROR");
    assert.equal(await stateOf(USER_A, pdf.id), "done");
    assert.equal(fileHits(await searchHits(USER_A, WORD), pdf.id).length, 1);

    const blank = await postText(USER_A, pdf.id, " \n\t");
    assert.equal(blank.status, 200, blank.text);
    assert.equal(await stateOf(USER_A, pdf.id), "scanned");
    assert.equal(fileHits(await searchHits(USER_A, WORD), pdf.id).length, 0);
    const named = fileHits(await searchHits(USER_A, NAME), pdf.id);
    assert.equal(named.length, 1);
    assert.equal(named[0].title, NAME);
  });

  test("抽取失败不留半截索引，别人看不见，重试后可以再写成 done", async () => {
    const pdf = await upload(USER_A, { name: NAME, contentType: "application/pdf", pageId: null }, PDF);
    const seeded = await postText(USER_A, pdf.id, WORD);
    assert.equal(seeded.status, 200, seeded.text);
    assert.equal(await stateOf(USER_A, pdf.id), "done");

    const failed = await postText(USER_A, pdf.id, JSON.stringify({ failed: true }), "application/json");
    assert.equal(failed.status, 200, failed.text);
    assert.equal(await stateOf(USER_A, pdf.id), "failed");
    assert.equal(fileHits(await searchHits(USER_A, WORD), pdf.id).length, 0);
    const named = fileHits(await searchHits(USER_A, NAME), pdf.id);
    assert.equal(named.length, 1);
    assert.equal(named[0].title, NAME);

    const restored = await postText(USER_A, pdf.id, WORD);
    assert.equal(restored.status, 200, restored.text);
    assert.equal(await stateOf(USER_A, pdf.id), "done");
    assert.equal(fileHits(await searchHits(USER_A, WORD), pdf.id).length, 1);

    assertError(await send(USER_B, `/api/files/${pdf.id}/text`), 404, "NOT_FOUND");
    assertError(await postText(USER_B, pdf.id, WORD), 404, "NOT_FOUND");
    assert.equal(fileHits(await searchHits(USER_B, WORD), pdf.id).length, 0);
    assert.equal(await stateOf(USER_A, pdf.id), "done");
  });

  test("恢复页面后，已经抽出的文字还在搜索里", async () => {
    const page = await send(USER_A, "/api/pages", {
      method: "POST",
      body: JSON.stringify({ title: "恢复页", icon: null, parentId: null }),
    });
    assert.equal(page.status, 201, page.text);
    const pageId = body(page).id;
    const pdf = await upload(USER_A, { name: "restore-ore.pdf", contentType: "application/pdf", pageId }, PDF);
    const saved = await postText(USER_A, pdf.id, WORD);
    assert.equal(saved.status, 200, saved.text);
    const trashed = await send(USER_A, `/api/pages/${pageId}`, { method: "DELETE" });
    assert.equal(trashed.status, 200, trashed.text);
    const restored = await send(USER_A, `/api/trash/${pageId}/restore`, { method: "POST" });
    assert.equal(restored.status, 200, restored.text);
    const found = fileHits(await searchHits(USER_A, WORD), pdf.id);
    assert.equal(found.length, 1);
    assert.equal(found[0].title.includes(WORD), true);
    assert.equal(found[0].title.includes("restore-ore.pdf"), true);
  });

  test("仓库和构建产物没有外部抽文本服务，Worker 不向外 fetch", () => {
    const needle = "mine" + "ru";
    for (const file of walk(root)) {
      if (file.endsWith(".png")) {
        continue;
      }
      const text = readFileSync(file, "utf8");
      assert.equal(text.toLowerCase().includes(needle), false, path.relative(root, file));
    }
    runNpm(["run", "build", "-w", "@workbench/worker"], {
      cwd: root,
      stdio: "pipe",
    });
    const prodEntry = path.join(root, "packages", "local-runtime", "src", "prod-handler.ts");
    const graph = productionGraph(prodEntry);
    assert.ok(graph.includes(path.join(root, "worker", "src", "handler.ts")));
    for (const file of graph) {
      assert.equal(readFileSync(file, "utf8").toLowerCase().includes(needle), false, path.relative(root, file));
    }
    for (const file of walk(path.join(root, "worker", "src"))) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, index) => {
        const code = line.replace(/\/\/.*$/, "");
        if (!code.includes("fetch(")) {
          return;
        }
        const allowed = code.includes("assets.fetch(") || code.includes("async fetch(");
        assert.equal(allowed, true, `${path.relative(root, file)}:${index + 1}`);
      });
    }
  });
});

function walk(dir, files = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === ".git" || entry === "qa") {
      continue;
    }
    if (dir === root && (entry === "HANDOFF.md" || entry === "plan")) {
      continue;
    }
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      walk(full, files);
    } else {
      files.push(full);
    }
  }
  return files;
}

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

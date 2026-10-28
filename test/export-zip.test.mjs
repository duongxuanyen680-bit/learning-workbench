import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { unstable_dev } from "wrangler";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workerDir = path.join(root, "worker");
const wranglerBin = path.join(root, "node_modules", ".bin", "wrangler");
const USER_A = "usr_test_a";
const USER_B = "usr_test_b";
const HEADER = "x-workbench-test-user";
const LIMIT_BYTES = 20 * 1024 * 1024;
const wranglerEnv = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" };
const NOTE_NAME = "导出说明.txt";
const RAW_NAME = `../secret/${"n".repeat(90)}.txt`;

let persistDir;
let worker;
let previousDir;
let zipReader;
let zipReaderDir;

function body(result) {
  return JSON.parse(result.text);
}

function assertError(result, status, code, message) {
  assert.equal(result.status, status, result.text);
  const parsed = body(result);
  assert.equal(parsed.error.code, code);
  assert.equal(parsed.error.message, message);
  assert.deepEqual(Object.keys(parsed.error).sort(), ["code", "message"]);
  assert.equal(Object.hasOwn(parsed, "stack"), false);
  assert.equal(result.text.includes("D1_ERROR"), false);
  assert.equal(result.bytes[0] === 0x50 && result.bytes[1] === 0x4b, false);
}

async function startWorker() {
  return unstable_dev("src/test-main.ts", {
    config: "wrangler.jsonc",
    local: true,
    persistTo: persistDir,
    ip: "127.0.0.1",
    inspectorPort: 0,
    logLevel: "error",
    experimental: {
      disableExperimentalWarning: true,
      testMode: true,
      disableDevRegistry: true,
    },
  });
}

async function restart() {
  await worker.stop();
  worker = await startWorker();
}

function d1(sql) {
  const stdout = execFileSync(
    wranglerBin,
    ["d1", "execute", "workbench", "--local", "--persist-to", persistDir, "--json", "--command", sql, "-c", "wrangler.jsonc"],
    { cwd: workerDir, env: wranglerEnv, encoding: "utf8" },
  );
  const parsed = JSON.parse(stdout.slice(stdout.indexOf("[")));
  return parsed[0].results;
}

async function send(user, pathname, options = {}) {
  const headers = new Headers(options.headers);
  if (user) {
    headers.set(HEADER, user);
  }
  const response = await worker.fetch(`http://127.0.0.1${pathname}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body,
  });
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { status: response.status, bytes, headers: response.headers, text: new TextDecoder().decode(bytes) };
}

async function postJson(user, pathname, payload) {
  return send(user, pathname, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

async function createPage(user, title) {
  const result = await postJson(user, "/api/pages", { title, icon: null, parentId: null });
  assert.equal(result.status, 201, result.text);
  return body(result);
}

async function putParagraph(user, pageId, text) {
  const saved = await send(user, `/api/pages/${pageId}/blocks`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      upserts: [
        {
          id: `b-${pageId}`,
          parentBlockId: null,
          sortKey: "a0",
          type: "paragraph",
          props: {},
          content: [{ type: "text", text, styles: {} }],
          baseVersion: null,
        },
      ],
      deletes: [],
    }),
  });
  assert.equal(saved.status, 200, saved.text);
}

async function livePageCount(user) {
  let count = 0;
  let cursor = null;
  for (;;) {
    const pathname = cursor === null ? "/api/pages?pageSize=50" : `/api/pages?pageSize=50&cursor=${encodeURIComponent(cursor)}`;
    const result = await send(user, pathname);
    assert.equal(result.status, 200, result.text);
    const page = body(result);
    count += page.pages.length;
    if (!page.nextCursor) {
      return count;
    }
    cursor = page.nextCursor;
  }
}

async function exportZip(user, payload) {
  return send(user, "/api/account/export", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: payload === undefined ? "{}" : JSON.stringify(payload),
  });
}

function expectedSafe(name) {
  let out = name.replaceAll("../", "_").replaceAll("..\\", "_");
  out = out.replace(/[^A-Za-z0-9._-]/g, "_");
  while (out.includes("..")) {
    out = out.replaceAll("..", "_");
  }
  out = out.slice(0, 80);
  return out.length > 0 ? out : "_";
}

async function loadZipReader() {
  if (zipReader) {
    return zipReader;
  }
  const ts = createRequire(import.meta.url)("typescript");
  const source = await readFile(path.join(root, "packages/domain/src/zip.ts"), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  zipReaderDir = await mkdtemp(path.join(tmpdir(), "workbench-zip-read-"));
  const file = path.join(zipReaderDir, "zip.mjs");
  await writeFile(file, compiled);
  zipReader = await import(pathToFileURL(file).href);
  return zipReader;
}

async function readEntries(result) {
  assert.equal(result.status, 200, result.text);
  assert.equal(result.headers.get("content-type"), "application/zip");
  const disposition = result.headers.get("content-disposition") ?? "";
  assert.equal(disposition.includes("workbench.zip"), true);
  assert.equal(disposition.includes("\r"), false);
  assert.equal(disposition.includes("\n"), false);
  const { readZipEntries } = await loadZipReader();
  const entries = readZipEntries(result.bytes);
  const map = new Map();
  for (const entry of entries) {
    assert.equal(typeof entry.name, "string");
    assert.equal(map.has(entry.name), false, entry.name);
    map.set(entry.name, Buffer.from(entry.data));
  }
  return map;
}

function namesInclude(map, needle) {
  for (const name of map.keys()) {
    if (name.includes(needle)) {
      return true;
    }
  }
  return false;
}

describe("workspace zip export", { concurrency: false }, () => {
  before(async () => {
    previousDir = process.cwd();
    process.chdir(workerDir);
    persistDir = await mkdtemp(path.join(tmpdir(), "workbench-zip-"));
    execFileSync(
      wranglerBin,
      ["d1", "migrations", "apply", "workbench", "--local", "--persist-to", persistDir, "-c", "wrangler.jsonc"],
      { cwd: workerDir, env: wranglerEnv, stdio: "pipe" },
    );
    worker = await startWorker();
  });

  after(async () => {
    if (worker) {
      await worker.stop();
    }
    if (persistDir) {
      await rm(persistDir, { recursive: true, force: true });
    }
    if (zipReaderDir) {
      await rm(zipReaderDir, { recursive: true, force: true });
    }
    if (previousDir) {
      process.chdir(previousDir);
    }
  });

  test("空用户只有说明文件", async () => {
    const entries = await readEntries(await exportZip(null, {}));
    assert.deepEqual([...entries.keys()], [NOTE_NAME]);
    const note = entries.get(NOTE_NAME).toString("utf8");
    assert.equal(note.includes("计算结果"), true);
    assert.equal(note.includes("导入不写回"), true);
  });

  test("20 个短页不含文件时 2 秒内返回", async () => {
    for (let index = 0; index < 20; index += 1) {
      const page = await createPage(null, `短页${index}`);
      await putParagraph(null, page.id, "短");
    }
    const started = performance.now();
    const entries = await readEntries(await exportZip(null, { includeFiles: true }));
    assert.equal(performance.now() - started < 2000, true, String(performance.now() - started));
    assert.equal([...entries.keys()].some((name) => name.startsWith("files/")), false);
    assert.equal([...entries.keys()].filter((name) => name.startsWith("pages/")).length, 20);
  });

  test("含一个 1MiB 文本文件时 2 秒内返回", async () => {
    const payload = Buffer.alloc(1024 * 1024, 0x61);
    const reserved = await postJson(null, "/api/files", {
      name: "big.txt",
      contentType: "text/plain",
      byteCount: payload.byteLength,
      pageId: null,
    });
    assert.equal(reserved.status, 201, reserved.text);
    const posted = body(reserved);
    const put = await send(null, posted.uploadPath, { method: "PUT", body: payload });
    assert.equal(put.status, 200, put.text);
    const started = performance.now();
    const entries = await readEntries(await exportZip(null, { includeFiles: true }));
    assert.equal(performance.now() - started < 2000, true, String(performance.now() - started));
    const file = entries.get(`files/${posted.id}/${expectedSafe("big.txt")}`);
    assert.ok(file);
    assert.deepEqual(file, payload);
  });

  test("甲的页、库和文件进包，乙、模板、垃圾箱和行页面不进", async () => {
    const page = await createPage(USER_A, "甲的笔记");
    await putParagraph(USER_A, page.id, "甲的句子");
    const host = await createPage(USER_A, "甲的库");
    const createdDb = await postJson(USER_A, "/api/databases", { pageId: host.id, placement: "page" });
    assert.equal(createdDb.status, 201, createdDb.text);
    const database = body(createdDb);
    const first = await postJson(USER_A, `/api/databases/${database.id}/rows`, { title: "第一行" });
    const second = await postJson(USER_A, `/api/databases/${database.id}/rows`, { title: "第二行" });
    assert.equal(first.status, 201, first.text);
    assert.equal(second.status, 201, second.text);
    const rowA = body(first).id;
    const rowB = body(second).id;
    const createdTemplate = await postJson(USER_A, "/api/templates", { kind: "page", title: "甲的模板", databaseId: null });
    assert.equal(createdTemplate.status, 201, createdTemplate.text);
    const template = body(createdTemplate);
    const trashed = await createPage(USER_A, "甲丢掉的");
    const removed = await send(USER_A, `/api/pages/${trashed.id}`, { method: "DELETE" });
    assert.equal(removed.status, 200, removed.text);
    const other = await createPage(USER_B, "乙的秘密");
    const bytes = Buffer.from("甲的附件字节\n");
    const reserved = await postJson(USER_A, "/api/files", {
      name: RAW_NAME,
      contentType: "text/plain",
      byteCount: bytes.byteLength,
      pageId: page.id,
    });
    assert.equal(reserved.status, 201, reserved.text);
    const file = body(reserved);
    const put = await send(USER_A, file.uploadPath, { method: "PUT", body: bytes });
    assert.equal(put.status, 200, put.text);

    const markdown = await send(USER_A, `/api/pages/${page.id}/markdown`);
    const csv = await send(USER_A, `/api/databases/${database.id}/csv`);
    assert.equal(markdown.status, 200, markdown.text);
    assert.equal(csv.status, 200, csv.text);
    const entries = await readEntries(await exportZip(USER_A, { includeFiles: true }));
    assert.deepEqual(entries.get(`pages/${page.id}.md`), Buffer.from(markdown.bytes));
    assert.deepEqual(entries.get(`databases/${database.id}.csv`), Buffer.from(csv.bytes));
    const safe = expectedSafe(RAW_NAME);
    assert.equal(safe.includes("/"), false);
    assert.equal(safe.includes(".."), false);
    assert.equal(safe.length <= 80, true);
    assert.equal(/^[A-Za-z0-9._-]+$/.test(safe), true);
    assert.deepEqual(entries.get(`files/${file.id}/${safe}`), bytes);
    const note = entries.get(NOTE_NAME).toString("utf8");
    assert.equal(note.includes("计算结果"), true);
    assert.equal(note.includes("导入不写回"), true);
    const packed = Buffer.concat([...entries.values()]);
    assert.equal(packed.includes(Buffer.from(other.id)), false);
    assert.equal(namesInclude(entries, other.id), false);
    assert.equal(namesInclude(entries, template.pageId), false);
    assert.equal(namesInclude(entries, trashed.id), false);
    assert.equal(entries.has(`pages/${rowA}.md`), false);
    assert.equal(entries.has(`pages/${rowB}.md`), false);
    assert.equal(entries.has(`pages/${template.pageId}.md`), false);
    assert.equal(entries.has(`pages/${trashed.id}.md`), false);

    const again = await readEntries(await exportZip(USER_A, {}));
    assert.deepEqual([...again.keys()].sort(), [...entries.keys()].sort());
    for (const [name, data] of entries) {
      assert.deepEqual(again.get(name), data);
    }
  });

  test("元数据超过 20MiB 时整包拒绝，只要文字则不带文件", async () => {
    const listed = body(await send(USER_A, "/api/files"));
    const file = listed.files.find((item) => item.name === RAW_NAME);
    assert.ok(file);
    await worker.stop();
    d1(`UPDATE files SET byte_count = ${LIMIT_BYTES + 1} WHERE user_id = '${USER_A}' AND id = '${file.id}'`);
    worker = await startWorker();
    const denied = await exportZip(USER_A, { includeFiles: true });
    assertError(denied, 400, "VALIDATION_ERROR", "Export is too large");
    const textOnly = await readEntries(await exportZip(USER_A, { includeFiles: false }));
    assert.equal([...textOnly.keys()].some((name) => name.startsWith("files/")), false);
    assert.equal(textOnly.has(NOTE_NAME), true);
    assert.equal([...textOnly.keys()].some((name) => name.startsWith("pages/")), true);
  });

  test("超过 200 条就拒绝，刚好 200 条可以导出", { timeout: 180000 }, async () => {
    const have = await livePageCount(USER_B);
    const missing = 199 - have;
    assert.equal(missing > 0, true, String(have));
    let marked = null;
    for (let index = 0; index < missing; index += 1) {
      const page = await createPage(USER_B, `乙的页${index}`);
      marked = page.id;
    }
    const full = await readEntries(await exportZip(USER_B, { includeFiles: false }));
    assert.equal(full.size, 200);
    assert.equal(full.has(`pages/${marked}.md`), true);
    assert.equal(full.has(NOTE_NAME), true);
    assert.equal([...full.keys()].some((name) => name.startsWith("files/")), false);
    await createPage(USER_B, "乙的超限页");
    const denied = await exportZip(USER_B, { includeFiles: false });
    assertError(denied, 400, "VALIDATION_ERROR", "Export is too large");
  });
});

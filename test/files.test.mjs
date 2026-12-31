import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startLocalWorker } from "../scripts/local-worker.mjs";
import { applyLocalMigrations, queryLocalSql, sqlitePathOf } from "../scripts/local-sql.mjs";

const { createFsObjectStore, openSqliteD1 } = await import("@workbench/local-runtime");
const { createTestHandler } = await import("@workbench/local-runtime/testing");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const USER_A = "usr_test_a";
const USER_B = "usr_test_b";
const HEADER = "x-workbench-test-user";
const CLOCK = "x-workbench-test-now";
const DAY = 24 * 60 * 60 * 1000;
const PENDING_MS = 15 * 60 * 1000;
const QUOTA = 5368709120;
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const PDF = Buffer.from("%PDF-1.1\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n");
const TXT = Buffer.from("笔记特征值\n");
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
const ID3 = Buffer.from("ID3\x03\x00\x00\x00");
const FTYP = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
const SVG = Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>");
const HTML = Buffer.from("<!doctype html><html></html>");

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
  assert.equal(Object.hasOwn(parsed, "stack"), false);
  assert.equal(result.text.includes("D1_ERROR"), false);
  assert.equal(result.text.includes(`${USER_A}/`), false);
  assert.equal(result.text.includes(`${USER_B}/`), false);
}

function assertNoObjectKey(text) {
  assert.equal(text.includes("r2_key"), false);
  assert.equal(text.includes("r2Key"), false);
  assert.equal(text.includes(`${USER_A}/`), false);
  assert.equal(text.includes(`${USER_B}/`), false);
}

async function startWorker() {
  return startLocalWorker({ persistDir });
}

async function restart() {
  await worker.stop();
  worker = await startWorker();
}

function d1(sql) {
  return queryLocalSql(persistDir, sql);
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

async function sendRaw(user, pathname, options = {}) {
  const headers = new Headers(options.headers);
  if (user) {
    headers.set(HEADER, user);
  }
  const response = await fetch(`${worker.origin}${pathname}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body,
  });
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { status: response.status, bytes, headers: response.headers, text: new TextDecoder().decode(bytes) };
}

function clock(ms) {
  return { [CLOCK]: String(ms) };
}

async function create(user, fields, headers) {
  const result = await send(user, "/api/pages", {
    method: "POST",
    headers,
    body: JSON.stringify(fields),
  });
  assert.equal(result.status, 201, result.text);
  return body(result);
}

async function workspace(user) {
  const result = await send(user, "/api/x-workbench-test-workspace");
  assert.equal(result.status, 200, result.text);
  assertNoObjectKey(result.text);
  return body(result);
}

function fileIds(snapshot) {
  return snapshot.files.map((file) => file.id);
}

function fileRow(snapshot, id) {
  return snapshot.files.find((file) => file.id === id) ?? null;
}

async function reserve(user, fields, headers) {
  return send(user, "/api/files", {
    method: "POST",
    headers,
    body: JSON.stringify(fields),
  });
}

async function upload(user, fields, bytes, headers) {
  const created = await reserve(user, { ...fields, byteCount: bytes.byteLength }, headers);
  assert.equal(created.status, 201, created.text);
  assertNoObjectKey(created.text);
  const posted = body(created);
  assert.equal(posted.method, "PUT");
  assert.equal(posted.uploadPath.startsWith(`/api/files/${posted.id}/content?exp=`), true);
  assert.equal(posted.uploadPath.includes("sig="), true);
  assert.equal(posted.uploadPath.includes("://"), false);
  const put = await sendRaw(user, posted.uploadPath, { method: "PUT", body: bytes, headers });
  assert.equal(put.status, 200, put.text);
  assertNoObjectKey(put.text);
  return { posted, meta: body(put) };
}

async function content(user, id) {
  return sendRaw(user, `/api/files/${id}/content`);
}

function assertDownload(result, bytes, contentType, disposition) {
  assert.equal(result.status, 200);
  assert.deepEqual(Buffer.from(result.bytes), Buffer.from(bytes));
  assert.equal(result.headers.get("content-type"), contentType);
  assert.equal(result.headers.get("x-content-type-options"), "nosniff");
  assert.equal(result.headers.get("cache-control"), "private, no-store");
  assert.equal(result.headers.get("content-disposition").startsWith(disposition), true);
  assert.equal(result.headers.get("content-disposition").includes("\r"), false);
  assert.equal(result.headers.get("content-disposition").includes("\n"), false);
  assert.equal(result.headers.get("content-disposition").includes("\""), false);
  const headerText = [...result.headers].map(([key, value]) => `${key}: ${value}`).join("\n");
  assertNoObjectKey(headerText);
}

function block(fields) {
  return {
    parentBlockId: null,
    sortKey: "a0",
    type: "paragraph",
    props: {},
    content: "",
    baseVersion: null,
    ...fields,
  };
}

async function putBlocks(user, pageId, upserts) {
  return send(user, `/api/pages/${pageId}/blocks`, {
    method: "PUT",
    body: JSON.stringify({ upserts, deletes: [] }),
  });
}

async function search(user, q) {
  return send(user, `/api/search?q=${encodeURIComponent(q)}`);
}

describe("files", { concurrency: false }, () => {
  before(async () => {
    previousDir = process.cwd();
    persistDir = await mkdtemp(path.join(tmpdir(), "workbench-files-"));
    applyLocalMigrations(persistDir);
    worker = await startWorker();
  });

  after(async () => {
    if (worker) {
      await worker.stop();
    }
    if (persistDir) {
      await rm(persistDir, { recursive: true, force: true });
    }
    if (previousDir) {
      process.chdir(previousDir);
    }
  });

  test("上传 PNG、PDF 和文本后再读到相同字节，删除后内容和对象都没有", async () => {
    const page = await create(USER_A, { title: "附件页" });
    const png = await upload(USER_A, { name: "图.png", contentType: "image/png", pageId: page.id }, PNG);
    const pdf = await upload(USER_A, { name: "稿.pdf", contentType: "application/pdf", pageId: page.id }, PDF);
    const note = await upload(USER_A, { name: "笔记.txt", contentType: "text/plain" }, TXT);
    const docx = await upload(USER_A, { name: "稿.docx", contentType: DOCX }, ZIP);
    assert.equal(png.meta.status, "ready");
    assert.equal(png.meta.contentType, "image/png");
    assert.equal(png.meta.pageId, page.id);
    assert.equal(note.meta.pageId, null);
    assert.deepEqual(Object.keys(png.meta).sort(), [
      "byteCount",
      "contentType",
      "createdAt",
      "id",
      "name",
      "pageId",
      "status",
      "updatedAt",
    ]);

    assertDownload(await content(USER_A, png.meta.id), PNG, "image/png", "inline;");
    assertDownload(await content(USER_A, pdf.meta.id), PDF, "application/pdf", "inline;");
    assertDownload(await content(USER_A, note.meta.id), TXT, "text/plain", "attachment;");
    assertDownload(await content(USER_A, docx.meta.id), ZIP, DOCX, "attachment;");

    const quoted = await upload(USER_A, { name: "say\"\r\nX.txt", contentType: "text/plain" }, Buffer.from("abcd"));
    const quotedBody = await content(USER_A, quoted.meta.id);
    assert.equal(quoted.meta.name, "say\"X.txt");
    assert.equal(quotedBody.headers.get("content-disposition"), "attachment; filename*=UTF-8''sayX.txt");

    const seen = fileRow(await workspace(USER_A), png.meta.id);
    assert.equal(seen.objectPresent, true);
    assert.equal(seen.status, "ready");
    assert.equal(seen.byteCount, PNG.byteLength);

    const removed = await send(USER_A, `/api/files/${png.meta.id}`, { method: "DELETE" });
    assert.deepEqual(body(removed), { id: png.meta.id, deleted: true });
    assertError(await send(USER_A, `/api/files/${png.meta.id}`), 404, "NOT_FOUND");
    assertError(await content(USER_A, png.meta.id), 404, "NOT_FOUND");
    assert.equal(fileRow(await workspace(USER_A), png.meta.id), null);
    assert.equal(fileRow(await workspace(USER_A), pdf.meta.id).objectPresent, true);
  });

  test("过大、空声明、过长正文、错魔数和不允许的类型都不会留下可下载对象", async () => {
    const before = fileIds(await workspace(USER_A));

    const oversize = await reserve(USER_A, { name: "大.png", contentType: "image/png", byteCount: 104857601 });
    assertError(oversize, 400, "VALIDATION_ERROR");
    assert.equal(body(oversize).error.message, "File is larger than 100MB");
    assert.deepEqual(fileIds(await workspace(USER_A)), before);

    const zero = await reserve(USER_A, { name: "空.txt", contentType: "text/plain", byteCount: 0 });
    assertError(zero, 400, "VALIDATION_ERROR");
    assert.equal(body(zero).error.message, "byteCount must be an integer from 1 to 100MB");
    const negative = await reserve(USER_A, { name: "负.txt", contentType: "text/plain", byteCount: -1 });
    assertError(negative, 400, "VALIDATION_ERROR");
    assert.equal(body(negative).error.message, "byteCount must be an integer from 1 to 100MB");

    const missingPage = await reserve(USER_A, {
      name: "孤儿.txt",
      contentType: "text/plain",
      byteCount: 1,
      pageId: "missing-page-id",
    });
    assertError(missingPage, 404, "NOT_FOUND");
    assert.deepEqual(fileIds(await workspace(USER_A)), before);

    const short = await reserve(USER_A, { name: "短.txt", contentType: "text/plain", byteCount: 4 });
    assert.equal(short.status, 201, short.text);
    const shortId = body(short).id;
    const longer = await sendRaw(USER_A, body(short).uploadPath, { method: "PUT", body: Buffer.from("hello") });
    assertError(longer, 400, "VALIDATION_ERROR");
    assert.equal(body(longer).error.message, "File size does not match the declaration");
    assertError(await content(USER_A, shortId), 404, "NOT_FOUND");
    const shortRow = fileRow(await workspace(USER_A), shortId);
    assert.equal(shortRow.objectPresent, false);
    assert.equal(shortRow.status, "pending");

    const pngAsPdf = await reserve(USER_A, { name: "假.pdf", contentType: "application/pdf", byteCount: PNG.byteLength });
    const pngAsPdfPut = await sendRaw(USER_A, body(pngAsPdf).uploadPath, { method: "PUT", body: PNG });
    assertError(pngAsPdfPut, 400, "VALIDATION_ERROR");
    assert.equal(body(pngAsPdfPut).error.message, "File contents do not match its type");
    assertError(await content(USER_A, body(pngAsPdf).id), 404, "NOT_FOUND");
    assert.equal(fileRow(await workspace(USER_A), body(pngAsPdf).id).objectPresent, false);

    const pdfAsPng = await reserve(USER_A, { name: "假.png", contentType: "image/png", byteCount: PDF.byteLength });
    const pdfAsPngPut = await sendRaw(USER_A, body(pdfAsPng).uploadPath, { method: "PUT", body: PDF });
    assertError(pdfAsPngPut, 400, "VALIDATION_ERROR");
    assert.equal(body(pdfAsPngPut).error.message, "File contents do not match its type");
    assertError(await content(USER_A, body(pdfAsPng).id), 404, "NOT_FOUND");
    assert.equal(fileRow(await workspace(USER_A), body(pdfAsPng).id).objectPresent, false);

    const mp3 = await reserve(USER_A, { name: "歌.mp3", contentType: "audio/mpeg", byteCount: ID3.byteLength });
    assertError(mp3, 400, "VALIDATION_ERROR");
    assert.equal(body(mp3).error.message, "File type is not allowed");
    const mp4 = await reserve(USER_A, { name: "片.mp4", contentType: "video/mp4", byteCount: FTYP.byteLength });
    assertError(mp4, 400, "VALIDATION_ERROR");
    assert.equal(body(mp4).error.message, "File type is not allowed");
    assertError(await content(USER_A, "no-such-file"), 404, "NOT_FOUND");

    const id3Text = await reserve(USER_A, { name: "伪装.txt", contentType: "text/plain", byteCount: ID3.byteLength });
    const id3Put = await sendRaw(USER_A, body(id3Text).uploadPath, { method: "PUT", body: ID3 });
    assertError(id3Put, 400, "VALIDATION_ERROR");
    assert.equal(body(id3Put).error.message, "File contents do not match its type");
    assertError(await content(USER_A, body(id3Text).id), 404, "NOT_FOUND");
    assert.equal(fileRow(await workspace(USER_A), body(id3Text).id).objectPresent, false);

    const ftypText = await reserve(USER_A, { name: "片.txt", contentType: "text/plain", byteCount: FTYP.byteLength });
    const ftypPut = await sendRaw(USER_A, body(ftypText).uploadPath, { method: "PUT", body: FTYP });
    assertError(ftypPut, 400, "VALIDATION_ERROR");
    assert.equal(body(ftypPut).error.message, "File contents do not match its type");
    assertError(await content(USER_A, body(ftypText).id), 404, "NOT_FOUND");
    assert.equal(fileRow(await workspace(USER_A), body(ftypText).id).objectPresent, false);

    const svg = await reserve(USER_A, { name: "图.txt", contentType: "text/plain", byteCount: SVG.byteLength });
    const svgPut = await sendRaw(USER_A, body(svg).uploadPath, { method: "PUT", body: SVG });
    assertError(svgPut, 400, "VALIDATION_ERROR");
    assert.equal(body(svgPut).error.message, "File contents do not match its type");
    assertError(await content(USER_A, body(svg).id), 404, "NOT_FOUND");
    assert.equal(fileRow(await workspace(USER_A), body(svg).id).objectPresent, false);
    assert.equal(svgPut.text.includes("image/svg"), false);

    const html = await reserve(USER_A, { name: "页.txt", contentType: "text/plain", byteCount: HTML.byteLength });
    const htmlPut = await sendRaw(USER_A, body(html).uploadPath, { method: "PUT", body: HTML });
    assertError(htmlPut, 400, "VALIDATION_ERROR");
    assert.equal(body(htmlPut).error.message, "File contents do not match its type");
    assertError(await content(USER_A, body(html).id), 404, "NOT_FOUND");
    assert.equal(fileRow(await workspace(USER_A), body(html).id).objectPresent, false);
    assert.equal(htmlPut.text.includes("text/html"), false);

    const svgType = await reserve(USER_A, { name: "图.svg", contentType: "image/svg+xml", byteCount: SVG.byteLength });
    assertError(svgType, 400, "VALIDATION_ERROR");
    assert.equal(body(svgType).error.message, "File type is not allowed");
    const htmlType = await reserve(USER_A, { name: "页.html", contentType: "text/html", byteCount: HTML.byteLength });
    assertError(htmlType, 400, "VALIDATION_ERROR");
    assert.equal(body(htmlType).error.message, "File type is not allowed");
  });

  test("B 用 A 的文件 id 读、下载、删除和完成上传都是 404，A 的文件还在", async () => {
    const ready = await upload(USER_A, { name: "甲.txt", contentType: "text/plain" }, Buffer.from("alpha"));
    const pending = await reserve(USER_A, { name: "待传.txt", contentType: "text/plain", byteCount: 4 });
    assert.equal(pending.status, 201, pending.text);
    const posted = body(pending);

    assertError(await send(USER_B, `/api/files/${ready.meta.id}`), 404, "NOT_FOUND");
    assertError(await content(USER_B, ready.meta.id), 404, "NOT_FOUND");
    assertError(await send(USER_B, `/api/files/${ready.meta.id}`, { method: "DELETE" }), 404, "NOT_FOUND");
    const stolen = await sendRaw(USER_B, posted.uploadPath, { method: "PUT", body: Buffer.from("beta") });
    assertError(stolen, 404, "NOT_FOUND");
    assertNoObjectKey(stolen.text);

    const still = await content(USER_A, ready.meta.id);
    assert.deepEqual(Buffer.from(still.bytes), Buffer.from("alpha"));
    assert.equal(fileRow(await workspace(USER_A), ready.meta.id).objectPresent, true);
    assert.equal(fileRow(await workspace(USER_B), ready.meta.id), null);
    assert.equal(fileRow(await workspace(USER_A), posted.id).status, "pending");
    assert.equal(fileRow(await workspace(USER_A), posted.id).objectPresent, false);

    const finished = await sendRaw(USER_A, posted.uploadPath, { method: "PUT", body: Buffer.from("beta") });
    assert.equal(finished.status, 200, finished.text);
    assert.deepEqual(Buffer.from((await content(USER_A, posted.id)).bytes), Buffer.from("beta"));
  });

  test("页标题、段落、表格和文件名里的特征值能被搜到，垃圾箱里暂时没有", async () => {
    const page = await create(USER_A, { title: "特征值页" });
    const saved = await putBlocks(USER_A, page.id, [
      block({ id: "blk-feat-p", content: "段落特征值" }),
      block({
        id: "blk-feat-t",
        sortKey: "a1",
        type: "table",
        content: { rows: [[{ type: "text", text: "单元格特征值", styles: {} }]] },
      }),
    ]);
    assert.equal(saved.status, 200, saved.text);
    const named = await upload(USER_A, { name: "特征值.txt", contentType: "text/plain", pageId: page.id }, TXT);
    const pending = await reserve(USER_A, {
      name: "待定特征值.txt",
      contentType: "text/plain",
      byteCount: 4,
      pageId: page.id,
    });
    assert.equal(pending.status, 201, pending.text);
    const pendingId = body(pending).id;

    const hits = body(await search(USER_A, "特征值"));
    const byId = new Map(hits.results.map((hit) => [hit.id, hit]));
    assert.equal(byId.get(page.id).kind, "page");
    assert.equal(byId.get(page.id).pageId, page.id);
    assert.equal(byId.get(page.id).title, "特征值页");
    assert.equal(byId.get(page.id).snippet.includes("特征值"), true);
    assert.equal(byId.get("blk-feat-p").kind, "block");
    assert.equal(byId.get("blk-feat-p").pageId, page.id);
    assert.equal(byId.get("blk-feat-p").title, "特征值页");
    assert.equal(byId.get("blk-feat-p").snippet.includes("段落特征值"), true);
    assert.equal(byId.get("blk-feat-t").kind, "block");
    assert.equal(byId.get("blk-feat-t").snippet.includes("单元格特征值"), true);
    assert.equal(byId.get(named.meta.id).kind, "file");
    assert.equal(byId.get(named.meta.id).pageId, page.id);
    assert.equal(byId.get(named.meta.id).title, "特征值.txt");
    assert.equal(byId.has(pendingId), false);
    assert.equal(hits.results.length <= 20, true);
    for (const hit of hits.results) {
      assert.deepEqual(Object.keys(hit).sort(), ["id", "kind", "pageId", "snippet", "title"]);
    }

    const short = body(await search(USER_A, "特征"));
    const shortIds = short.results.map((hit) => hit.id);
    assert.equal(shortIds.includes(page.id), true);
    assert.equal(shortIds.includes("blk-feat-p"), true);
    assert.equal(shortIds.includes("blk-feat-t"), true);
    assert.equal(shortIds.includes(named.meta.id), true);
    assert.equal(shortIds.includes(pendingId), false);

    const theirs = body(await search(USER_B, "特征值"));
    const hidden = new Set([page.id, "blk-feat-p", "blk-feat-t", named.meta.id, pendingId]);
    assert.equal(theirs.results.some((hit) => hidden.has(hit.id)), false);
    assert.equal(theirs.results.some((hit) => `${hit.title}${hit.snippet}`.includes("特征值")), false);

    const trashed = await send(USER_A, `/api/pages/${page.id}`, { method: "DELETE" });
    assert.equal(trashed.status, 200, trashed.text);
    const whileTrash = body(await search(USER_A, "特征值"));
    assert.equal(whileTrash.results.some((hit) => hidden.has(hit.id)), false);
    assert.equal(fileRow(await workspace(USER_A), named.meta.id).objectPresent, true);

    const restored = await send(USER_A, `/api/trash/${page.id}/restore`, { method: "POST" });
    assert.equal(restored.status, 200, restored.text);
    const again = body(await search(USER_A, "特征值"));
    const againIds = again.results.map((hit) => hit.id);
    assert.equal(againIds.includes(page.id), true);
    assert.equal(againIds.includes("blk-feat-p"), true);
    assert.equal(againIds.includes("blk-feat-t"), true);
    assert.equal(againIds.includes(named.meta.id), true);

    const empty = await search(USER_A, "");
    assertError(empty, 400, "VALIDATION_ERROR");
    assert.equal(body(empty).error.message, "Search query is empty");
    const missing = await send(USER_A, "/api/search");
    assertError(missing, 400, "VALIDATION_ERROR");
    assert.equal(body(missing).error.message, "Search query is empty");
    const tooLong = await search(USER_A, "值".repeat(81));
    assertError(tooLong, 400, "VALIDATION_ERROR");
    assert.equal(body(tooLong).error.message, "Search query is too long");

    const injected = body(await search(USER_A, "特征值\" OR \"page"));
    assert.equal(injected.results.every((hit) => `${hit.title}\n${hit.snippet}`.includes("特征值\" OR \"page")), true);
    const percents = body(await search(USER_A, "%"));
    assert.equal(percents.results.every((hit) => hit.title.includes("%") || hit.snippet.includes("%")), true);
  });

  test("06 只在历史中引用的附件仍受保护，手动和定时清理都保留关联页面", async () => {
    const time = Date.UTC(2026, 10, 1);
    const owner = await create(USER_A, { title: "附件宿主" }, clock(time));
    const page = await create(USER_A, { title: "历史引用" }, clock(time));
    const image = await upload(USER_A, { name: "历史.png", contentType: "image/png", pageId: owner.id }, PNG, clock(time));
    const pathName = `/api/pages/${page.id}`;
    assert.equal((await putBlocks(USER_A, page.id, [block({
      id: "history-image", type: "imageBlock", props: { fileId: image.meta.id, name: "历史.png", contentType: "image/png" }, content: null,
    })])).status, 200);
    const snapshot = await send(USER_A, pathName + "/snapshots", {
      method: "POST", body: JSON.stringify({ source: "manual" }),
    });
    assert.equal(snapshot.status, 200, snapshot.text);
    assert.equal((await send(USER_A, pathName + "/blocks", {
      method: "PUT", body: JSON.stringify({ upserts: [], deletes: [{ id: "history-image", baseVersion: 1 }] }),
    })).status, 200);
    assert.equal((await send(USER_A, "/api/trash/blocks/history-image", { method: "DELETE" })).status, 200);
    assertError(await send(USER_A, `/api/files/${image.meta.id}`, { method: "DELETE" }), 409, "CONFLICT");
    for (const id of [owner.id, page.id]) {
      assert.equal((await send(USER_A, `/api/pages/${id}`, { method: "DELETE", headers: clock(time) })).status, 200);
      assertError(await send(USER_A, `/api/trash/${id}`, { method: "DELETE", headers: clock(time) }), 409, "CONFLICT");
    }
    const remaining = await send(USER_A, "/api/trash", { headers: clock(time + 31 * DAY) });
    assert.equal(remaining.status, 200, remaining.text);
    for (const id of [owner.id, page.id]) {
      assert.ok(body(remaining).pages.some((item) => item.id === id));
      assert.equal((await send(USER_A, `/api/trash/${id}/restore`, { method: "POST" })).status, 200);
    }
    assert.equal((await send(USER_A, pathName + `/snapshots/${body(snapshot).id}/restore`, { method: "POST" })).status, 200);
    assert.equal((await content(USER_A, image.meta.id)).status, 200);
  });

  test("图片块只能引用自己的 ready 图片，文件删了以后原来的引用还能再保存", async () => {
    const page = await create(USER_A, { title: "块引用" });
    const image = await upload(USER_A, { name: "块图.png", contentType: "image/png", pageId: page.id }, PNG);
    const imageBlock = block({
      id: "blk-file-img",
      type: "imageBlock",
      props: { fileId: image.meta.id, name: image.meta.name, contentType: "image/png" },
      content: null,
    });
    const saved = await putBlocks(USER_A, page.id, [imageBlock]);
    assert.equal(saved.status, 200, saved.text);
    assert.equal(body(saved).blocks[0].type, "imageBlock");
    assert.equal(body(saved).blocks[0].content, null);

    const lied = block({
      ...imageBlock,
      id: "blk-file-lie",
      sortKey: "a4",
      props: { fileId: image.meta.id, name: image.meta.name, contentType: "text/html" },
    });
    const wrongType = await putBlocks(USER_A, page.id, [lied]);
    assertError(wrongType, 400, "VALIDATION_ERROR");
    assert.equal(body(wrongType).error.message, "File reference is not allowed");

    const switched = block({
      ...imageBlock,
      type: "pdfBlock",
      baseVersion: 1,
    });
    const switchedResult = await putBlocks(USER_A, page.id, [switched]);
    assertError(switchedResult, 400, "VALIDATION_ERROR");
    assert.equal(body(switchedResult).error.message, "File reference is not allowed");
    const stillImage = body(await send(USER_A, `/api/pages/${page.id}/blocks`));
    assert.equal(stillImage.blocks.find((item) => item.id === "blk-file-img").type, "imageBlock");

    const pdfBlock = block({
      id: "blk-file-pdf",
      sortKey: "a1",
      type: "pdfBlock",
      props: { fileId: image.meta.id, name: image.meta.name, contentType: "image/png" },
      content: null,
    });
    const wrongKind = await putBlocks(USER_A, page.id, [pdfBlock]);
    assertError(wrongKind, 400, "VALIDATION_ERROR");
    assert.equal(body(wrongKind).error.message, "File reference is not allowed");

    const missing = block({
      id: "blk-file-miss",
      sortKey: "a2",
      type: "imageBlock",
      props: { fileId: "missing-file-id", name: "无.png", contentType: "image/png" },
      content: null,
    });
    assertError(await putBlocks(USER_A, page.id, [missing]), 400, "VALIDATION_ERROR");

    const planted = await putBlocks(USER_A, page.id, [
      block({ id: "blk-file-para", sortKey: "a5", props: { fileId: "missing-file-id" }, content: "普通段" }),
    ]);
    assert.equal(planted.status, 200, planted.text);
    const promoted = block({
      id: "blk-file-para",
      sortKey: "a5",
      type: "imageBlock",
      props: { fileId: "missing-file-id", name: "无.png", contentType: "image/png" },
      content: null,
      baseVersion: 1,
    });
    assertError(await putBlocks(USER_A, page.id, [promoted]), 400, "VALIDATION_ERROR");
    const keptParagraph = body(await send(USER_A, `/api/pages/${page.id}/blocks`));
    assert.equal(keptParagraph.blocks.find((item) => item.id === "blk-file-para").type, "paragraph");

    const indexed = body(await search(USER_A, image.meta.id));
    assert.equal(indexed.results.some((hit) => hit.id === "blk-file-img"), false);

    const removed = await send(USER_A, `/api/files/${image.meta.id}`, { method: "DELETE" });
    assertError(removed, 409, "CONFLICT");
    assert.equal((await content(USER_A, image.meta.id)).status, 200);
    // Simulate a missing legacy attachment without bypassing the API guard in production.
    queryLocalSql(persistDir, `DELETE FROM files WHERE id = '${image.meta.id}'`);
    const again = block({ ...imageBlock, baseVersion: 1 });
    const kept = await putBlocks(USER_A, page.id, [
      again,
      block({ id: "blk-file-note", sortKey: "a3", content: "文件已删仍可改这一页" }),
    ]);
    assert.equal(kept.status, 200, kept.text);
    const listed = body(await send(USER_A, `/api/pages/${page.id}/blocks`));
    const found = new Map(listed.blocks.map((item) => [item.id, item]));
    assert.equal(found.get("blk-file-img").props.fileId, image.meta.id);
    assert.equal(found.get("blk-file-note").content, "文件已删仍可改这一页");
    assertError(await content(USER_A, image.meta.id), 404, "NOT_FOUND");
  });

  test("资料库只列出自己的 ready 文件，并且能按游标翻页", async () => {
    const first = await upload(USER_B, { name: "乙一.txt", contentType: "text/plain" }, Buffer.from("one1"));
    const second = await upload(USER_B, { name: "乙二.txt", contentType: "text/plain" }, Buffer.from("two2"));
    const pending = await reserve(USER_B, { name: "乙待.txt", contentType: "text/plain", byteCount: 3 });
    assert.equal(pending.status, 201, pending.text);
    const seen = [];
    let cursor = null;
    for (let index = 0; index < 50; index += 1) {
      const pathName = cursor === null ? "/api/files?pageSize=1" : `/api/files?pageSize=1&cursor=${encodeURIComponent(cursor)}`;
      const result = await send(USER_B, pathName);
      assert.equal(result.status, 200, result.text);
      assertNoObjectKey(result.text);
      const parsed = body(result);
      assert.equal(parsed.files.length <= 1, true);
      for (const file of parsed.files) {
        assert.equal(file.status, "ready");
        assert.equal(Object.hasOwn(file, "r2_key"), false);
        seen.push(file.id);
      }
      cursor = parsed.nextCursor;
      if (cursor === null) {
        break;
      }
    }
    assert.equal(cursor, null);
    assert.equal(new Set(seen).size, seen.length);
    assert.equal(seen.includes(first.meta.id), true);
    assert.equal(seen.includes(second.meta.id), true);
    assert.equal(seen.includes(body(pending).id), false);
    const mine = body(await send(USER_A, "/api/files?pageSize=50"));
    assert.equal(mine.files.some((file) => file.id === first.meta.id), false);
  });

  async function preparePutRace(t) {
    const now = Date.UTC(2026, 9, 24, 11);
    const fields = { name: "竞态.txt", contentType: "text/plain", byteCount: 4 };
    const created = await reserve(USER_A, fields, clock(now));
    assert.equal(created.status, 201, created.text);
    const { id, uploadPath } = body(created);

    // 与 HTTP 服务共用数据库和对象目录，只拦截当前 PUT 的存储操作。
    const db = openSqliteD1(sqlitePathOf(persistDir));
    t.after(() => db.close());
    const store = createFsObjectStore(path.join(persistDir, "blobs"));
    async function uploadWith(overrides) {
      const objects = { ...store, delete: t.mock.fn(store.delete), ...overrides };
      const handle = createTestHandler({
        db,
        objects,
        assets: { fetch: async () => new Response("Not found", { status: 404 }) },
      });
      const response = await handle(new Request(new URL(uploadPath, worker.origin), {
        method: "PUT",
        headers: { [HEADER]: USER_A, ...clock(now) },
        body: "race",
      }));
      return { id, status: response.status, text: await response.text(), objects };
    }
    return { store, now, fields, uploadPath, id, uploadWith };
  }

  test("PUT 落盘前槽位已被并发申请清理，返回上传过期并删除晚写入的孤儿对象", async (t) => {
    const { store, now, fields, id, uploadWith } = await preparePutRace(t);
    const put = t.mock.fn(async (key, bytes) => {
      const next = await reserve(USER_A, fields, clock(now + PENDING_MS + 1));
      assert.equal(next.status, 201, next.text);
      assert.equal(fileRow(await workspace(USER_A), id), null);
      await store.put(key, bytes);
    });
    const result = await uploadWith({ put });
    assert.equal(put.mock.callCount(), 1);
    assert.equal(result.status, 409, result.text);
    assert.deepEqual(body(result), { error: { code: "CONFLICT", message: "Upload expired" } });
    assert.equal(fileRow(await workspace(USER_A), id), null);
    const [key] = put.mock.calls[0].arguments;
    assert.equal(await store.get(key), null);
  });

  async function putWithHeadRace(t, readHead) {
    const { store, now, fields, uploadPath, id, uploadWith } = await preparePutRace(t);
    const get = t.mock.fn(async (key) => {
      const stored = await store.get(key);
      assert.equal(await new Response(stored.body).text(), "race");
      return readHead({ store, key, now, fields, uploadPath, id });
    });
    const result = await uploadWith({ get });
    assert.equal(get.mock.callCount(), 1);
    return result;
  }

  test("PUT 写入后、读取文件头前被并发申请清理，返回上传过期", async (t) => {
    const result = await putWithHeadRace(t, async ({ store, key, now, fields }) => {
      const next = await reserve(USER_A, fields, clock(now + PENDING_MS + 1));
      assert.equal(next.status, 201, next.text);
      const missing = await store.get(key);
      assert.equal(missing, null);
      return missing;
    });
    assert.equal(result.status, 409, result.text);
    assert.deepEqual(body(result), { error: { code: "CONFLICT", message: "Upload expired" } });
    assert.equal(fileRow(await workspace(USER_A), result.id), null);
  });

  test("PUT 回读对象缺失且槽位已过期，清理残留的 pending 行", async (t) => {
    const result = await putWithHeadRace(t, async ({ store, key, id }) => {
      await store.delete(key);
      d1(`UPDATE files SET expires_at = 0 WHERE id = '${id}'`);
      return store.get(key);
    });
    assertError(result, 409, "CONFLICT");
    assert.equal(body(result).error.message, "Upload expired");
    assert.equal(fileRow(await workspace(USER_A), result.id), null);
  });

  test("PUT 回读对象缺失时，另一上传已完成则返回其元数据并保留字节", async (t) => {
    let completed;
    const result = await putWithHeadRace(t, async ({ store, key, now, uploadPath }) => {
      await store.delete(key);
      const missing = await store.get(key);
      assert.equal(missing, null);
      completed = await sendRaw(USER_A, uploadPath, { method: "PUT", body: "done", headers: clock(now) });
      assert.equal(completed.status, 200, completed.text);
      return missing;
    });
    assert.equal(result.status, 200, result.text);
    assert.deepEqual(body(result), body(completed));
    assert.equal((await content(USER_A, result.id)).text, "done");
  });

  test("PUT 回读对象缺失但槽位仍有效，返回冲突并保留 pending", async (t) => {
    const result = await putWithHeadRace(t, async ({ store, key }) => {
      await store.delete(key);
      return store.get(key);
    });
    assertError(result, 409, "CONFLICT");
    assert.equal(body(result).error.message, "Upload content missing");
    assert.equal(result.objects.delete.mock.callCount(), 0);
    assert.equal(fileRow(await workspace(USER_A), result.id).status, "pending");
  });

  test("PUT 查槽位前已被并发申请清理，返回 404 且不写入对象", async (t) => {
    const { store, now, fields, id, uploadWith } = await preparePutRace(t);
    const next = await reserve(USER_A, fields, clock(now + PENDING_MS + 1));
    assert.equal(next.status, 201, next.text);
    assert.equal(fileRow(await workspace(USER_A), id), null);
    const put = t.mock.fn(async (key, bytes) => store.put(key, bytes));
    const result = await uploadWith({ put });
    assert.equal(put.mock.callCount(), 0);
    assertError(result, 404, "NOT_FOUND");
    assert.equal(fileRow(await workspace(USER_A), id), null);
    assertError(await content(USER_A, id), 404, "NOT_FOUND");
  });

  test("已经传好的文件再次 PUT 不改字节，过期和坏签名也不会变成别人的文件", async () => {
    const note = await upload(USER_A, { name: "稳定.txt", contentType: "text/plain" }, Buffer.from("same"));
    const again = await sendRaw(USER_A, `/api/files/${note.meta.id}/content`, {
      method: "PUT",
      body: Buffer.from("same"),
    });
    assert.equal(again.status, 200, again.text);
    const swapped = await sendRaw(USER_A, `/api/files/${note.meta.id}/content`, {
      method: "PUT",
      body: Buffer.from("SWAP"),
    });
    assert.equal(swapped.status, 200, swapped.text);
    assert.deepEqual(Buffer.from((await content(USER_A, note.meta.id)).bytes), Buffer.from("same"));

    const origin = Date.UTC(2026, 9, 24, 8);
    const pending = await reserve(USER_A, { name: "会过期.txt", contentType: "text/plain", byteCount: 4 }, clock(origin));
    assert.equal(pending.status, 201, pending.text);
    const posted = body(pending);
    const late = await sendRaw(USER_A, posted.uploadPath, {
      method: "PUT",
      body: Buffer.from("late"),
      headers: clock(origin + PENDING_MS + 1),
    });
    assertError(late, 409, "CONFLICT");
    assert.equal(body(late).error.message, "Upload expired");
    assert.equal(fileRow(await workspace(USER_A), posted.id), null);
    const replacement = await reserve(
      USER_A,
      { name: "补位.txt", contentType: "text/plain", byteCount: 4 },
      clock(origin + PENDING_MS + 1),
    );
    assert.equal(replacement.status, 201, replacement.text);

    const signed = await reserve(USER_A, { name: "签名.txt", contentType: "text/plain", byteCount: 4 });
    const slot = body(signed);
    const brokenPath = slot.uploadPath.replace(/sig=([^&]+)/, (_match, sig) => `sig=${sig.slice(0, -1)}x`);
    const bad = await sendRaw(USER_A, brokenPath, { method: "PUT", body: Buffer.from("nope") });
    assertError(bad, 400, "VALIDATION_ERROR");
    assert.equal(body(bad).error.message, "Upload signature is invalid");
    assert.equal(fileRow(await workspace(USER_A), slot.id).status, "pending");
    assert.equal(fileRow(await workspace(USER_A), slot.id).objectPresent, false);
    const withAlgorithm = await sendRaw(USER_A, `${slot.uploadPath}&alg=none`, { method: "PUT", body: Buffer.from("good") });
    assert.equal(withAlgorithm.status, 200, withAlgorithm.text);
    assert.equal(body(withAlgorithm).contentType, "text/plain");
    assert.deepEqual(Buffer.from((await content(USER_A, slot.id)).bytes), Buffer.from("good"));
  });

  test("并发 PUT 与过期清理竞争时，结果与库及对象状态一致", async () => {
    const raceAt = Date.UTC(2026, 9, 24, 11);
    const racing = await reserve(
      USER_A,
      { name: "竞态.txt", contentType: "text/plain", byteCount: 4 },
      clock(raceAt),
    );
    assert.equal(racing.status, 201, racing.text);
    const raceSlot = body(racing);
    const [finished, alongside] = await Promise.all([
      sendRaw(USER_A, raceSlot.uploadPath, { method: "PUT", body: Buffer.from("race"), headers: clock(raceAt) }),
      reserve(USER_A, { name: "同时.txt", contentType: "text/plain", byteCount: 1 }, clock(raceAt + PENDING_MS + 1)),
    ]);
    assert.equal(alongside.status === 201 || alongside.status === 400, true, alongside.text);
    const raced = fileRow(await workspace(USER_A), raceSlot.id);
    if (finished.status === 200) {
      assert.equal(raced?.status, "ready");
      assert.equal(raced.objectPresent, true);
      const downloaded = await content(USER_A, raceSlot.id);
      assert.equal(downloaded.status, 200);
      assert.equal(downloaded.text, "race");
    } else if (finished.status === 409) {
      assertError(finished, 409, "CONFLICT");
      assert.equal(raced, null);
      assertError(await content(USER_A, raceSlot.id), 404, "NOT_FOUND");
    } else {
      assertError(finished, 404, "NOT_FOUND");
      assert.equal(raced, null);
      assertError(await content(USER_A, raceSlot.id), 404, "NOT_FOUND");
    }
  });

  test("彻底删除和 30 天清理会去掉文件行和对象，另一个用户的时钟清不掉", async () => {
    const origin = Date.UTC(2026, 9, 24, 9);
    const hardPage = await create(USER_A, { title: "马上清" }, clock(origin));
    const hardFile = await upload(
      USER_A,
      { name: "马上清.txt", contentType: "text/plain", pageId: hardPage.id },
      Buffer.from("gone"),
      clock(origin),
    );
    assert.equal(fileRow(await workspace(USER_A), hardFile.meta.id).objectPresent, true);
    assert.equal((await send(USER_A, `/api/pages/${hardPage.id}`, { method: "DELETE", headers: clock(origin) })).status, 200);
    const purged = await send(USER_A, `/api/trash/${hardPage.id}`, { method: "DELETE", headers: clock(origin) });
    assert.deepEqual(body(purged), { id: hardPage.id, deleted: true });
    assert.equal(fileRow(await workspace(USER_A), hardFile.meta.id), null);
    assertError(await content(USER_A, hardFile.meta.id), 404, "NOT_FOUND");

    const stalePage = await create(USER_A, { title: "三十天后" }, clock(origin));
    const staleFile = await upload(
      USER_A,
      { name: "三十天后.txt", contentType: "text/plain", pageId: stalePage.id },
      Buffer.from("wait"),
      clock(origin),
    );
    assert.equal((await send(USER_A, `/api/pages/${stalePage.id}`, {
      method: "DELETE",
      headers: clock(origin),
    })).status, 200);

    const other = await send(USER_B, "/api/trash", { headers: clock(origin + 31 * DAY) });
    assert.equal(other.status, 200, other.text);
    assert.equal(fileRow(await workspace(USER_A), staleFile.meta.id).objectPresent, true);
    assert.equal((await content(USER_A, staleFile.meta.id)).status, 200);

    const at29 = await send(USER_A, "/api/trash", { headers: clock(origin + 29 * DAY) });
    assert.equal(at29.status, 200, at29.text);
    assert.equal(fileRow(await workspace(USER_A), staleFile.meta.id).objectPresent, true);

    const at31 = await send(USER_A, "/api/trash", { headers: clock(origin + 31 * DAY) });
    assert.equal(at31.status, 200, at31.text);
    assert.equal(fileRow(await workspace(USER_A), staleFile.meta.id), null);
    assertError(await send(USER_A, `/api/files/${staleFile.meta.id}`), 404, "NOT_FOUND");
    assertError(await content(USER_A, staleFile.meta.id), 404, "NOT_FOUND");
  });

  test("额度按 ready 和未过期的 pending 一起算，并行申请只有一条能成功", async () => {
    const held = await upload(USER_A, { name: "占位.txt", contentType: "text/plain" }, Buffer.from("q"));
    const before = fileIds(await workspace(USER_A));
    await worker.stop();
    d1(`UPDATE files SET byte_count = 0 WHERE user_id = 'usr_test_a' AND id != '${held.meta.id}'`);
    d1(`UPDATE files SET byte_count = ${QUOTA}, status = 'ready' WHERE user_id = 'usr_test_a' AND id = '${held.meta.id}'`);
    worker = await startWorker();
    try {
      const denied = await reserve(USER_A, { name: "再要.txt", contentType: "text/plain", byteCount: 1 });
      assertError(denied, 400, "VALIDATION_ERROR");
      assert.equal(body(denied).error.message, "Storage quota exceeded");
      assert.deepEqual(fileIds(await workspace(USER_A)), before);
    } finally {
      await worker.stop();
      d1("UPDATE files SET byte_count = 1 WHERE user_id = 'usr_test_a'");
      worker = await startWorker();
    }

    const anchor = await upload(USER_A, { name: "并行锚.txt", contentType: "text/plain" }, Buffer.from("p"));
    await worker.stop();
    d1(`UPDATE files SET byte_count = 0 WHERE user_id = 'usr_test_a' AND id != '${anchor.meta.id}'`);
    d1(`UPDATE files SET byte_count = ${QUOTA - 10}, status = 'ready' WHERE user_id = 'usr_test_a' AND id = '${anchor.meta.id}'`);
    worker = await startWorker();
    try {
      await send(USER_A, "/api/me");
      const pair = await Promise.all([
        reserve(USER_A, { name: "并行一.txt", contentType: "text/plain", byteCount: 8 }),
        reserve(USER_A, { name: "并行二.txt", contentType: "text/plain", byteCount: 8 }),
      ]);
      const created = pair.filter((result) => result.status === 201);
      const rejected = pair.filter((result) => result.status === 400);
      assert.equal(created.length, 1, pair.map((result) => `${result.status} ${result.text}`).join(" | "));
      assert.equal(rejected.length, 1);
      assert.equal(body(rejected[0]).error.message, "Storage quota exceeded");
      const ids = fileIds(await workspace(USER_A));
      assert.equal(ids.includes(body(created[0]).id), true);
      assert.equal(ids.filter((id) => id === body(created[0]).id).length, 1);
      assert.equal(pair.filter((result) => result.status === 201).length, 1);
    } finally {
      await worker.stop();
      d1("UPDATE files SET byte_count = 1 WHERE user_id = 'usr_test_a'");
      worker = await startWorker();
    }

    const origin = Date.UTC(2026, 9, 24, 10);
    const pending = await reserve(
      USER_A,
      { name: "占满待传.txt", contentType: "text/plain", byteCount: 4 },
      clock(origin),
    );
    assert.equal(pending.status, 201, pending.text);
    const pendingId = body(pending).id;
    await worker.stop();
    d1(`UPDATE files SET byte_count = 0 WHERE user_id = 'usr_test_a' AND id != '${pendingId}'`);
    d1(`UPDATE files SET byte_count = ${QUOTA} WHERE user_id = 'usr_test_a' AND id = '${pendingId}'`);
    worker = await startWorker();
    try {
      const blocked = await reserve(
        USER_A,
        { name: "还早.txt", contentType: "text/plain", byteCount: 1 },
        clock(origin),
      );
      assertError(blocked, 400, "VALIDATION_ERROR");
      assert.equal(body(blocked).error.message, "Storage quota exceeded");
      assert.equal(fileRow(await workspace(USER_A), pendingId).status, "pending");
      const freed = await reserve(
        USER_A,
        { name: "过期后.txt", contentType: "text/plain", byteCount: 1 },
        clock(origin + PENDING_MS + 1),
      );
      assert.equal(freed.status, 201, freed.text);
      assert.equal(fileRow(await workspace(USER_A), pendingId), null);
      assert.equal(fileIds(await workspace(USER_A)).includes(body(freed).id), true);
    } finally {
      await worker.stop();
      d1("UPDATE files SET byte_count = 1 WHERE user_id = 'usr_test_a'");
      worker = await startWorker();
    }
  });
});

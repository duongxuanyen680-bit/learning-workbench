import assert from "node:assert/strict";
import path from "node:path";
import { describe, test } from "node:test";
import { sqlitePathOf } from "../scripts/local-sql.mjs";
import { assertError, openApi } from "./helpers/api-suite.mjs";
import { block, clock, readResponse, USER_A, USER_B, USER_HEADER } from "./helpers/records.mjs";

const { worker, send, sql, sendBlocks, createPage } = await openApi();
const { createFsObjectStore, openSqliteD1 } = await import("@workbench/local-runtime");
const { createTestHandler } = await import("@workbench/local-runtime/testing");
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

/** 错误响应里没有对象存储的路径。 */
function assertSafeError(result, status, code) {
  assertError(result, status, code);
  assert.equal(result.text.includes(`${USER_A}/`), false);
  assert.equal(result.text.includes(`${USER_B}/`), false);
}

function assertNoObjectKey(text) {
  assert.equal(text.includes("r2_key"), false);
  assert.equal(text.includes("r2Key"), false);
  assert.equal(text.includes(`${USER_A}/`), false);
  assert.equal(text.includes(`${USER_B}/`), false);
}

async function workspace(user) {
  const result = await send(user, "/api/x-workbench-test-workspace");
  assert.equal(result.status, 200, result.text);
  assertNoObjectKey(result.text);
  return result.body;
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
  const posted = created.body;
  assert.equal(posted.method, "PUT");
  assert.equal(posted.uploadPath.startsWith(`/api/files/${posted.id}/content?exp=`), true);
  assert.equal(posted.uploadPath.includes("sig="), true);
  assert.equal(posted.uploadPath.includes("://"), false);
  const put = await send(user, posted.uploadPath, { method: "PUT", body: bytes, headers });
  assert.equal(put.status, 200, put.text);
  assertNoObjectKey(put.text);
  return { posted, meta: put.body };
}

async function content(user, id) {
  return send(user, `/api/files/${id}/content`);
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

async function search(user, q) {
  return send(user, `/api/search?q=${encodeURIComponent(q)}`);
}

describe("files", { concurrency: false }, () => {
  test("上传 PNG、PDF 和文本后再读到相同字节，删除后内容和对象都没有", async () => {
    const page = await createPage(USER_A, { title: "附件页" });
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
    assert.deepEqual(removed.body, { id: png.meta.id, deleted: true });
    assertSafeError(await send(USER_A, `/api/files/${png.meta.id}`), 404, "NOT_FOUND");
    assertSafeError(await content(USER_A, png.meta.id), 404, "NOT_FOUND");
    assert.equal(fileRow(await workspace(USER_A), png.meta.id), null);
    assert.equal(fileRow(await workspace(USER_A), pdf.meta.id).objectPresent, true);
  });

  test("过大、空声明、过长正文、错魔数和不允许的类型都不会留下可下载对象", async () => {
    const before = fileIds(await workspace(USER_A));

    const oversize = await reserve(USER_A, { name: "大.png", contentType: "image/png", byteCount: 104857601 });
    assertSafeError(oversize, 400, "VALIDATION_ERROR");
    assert.equal(oversize.body.error.message, "File is larger than 100MB");
    assert.deepEqual(fileIds(await workspace(USER_A)), before);

    const zero = await reserve(USER_A, { name: "空.txt", contentType: "text/plain", byteCount: 0 });
    assertSafeError(zero, 400, "VALIDATION_ERROR");
    assert.equal(zero.body.error.message, "byteCount must be an integer from 1 to 100MB");
    const negative = await reserve(USER_A, { name: "负.txt", contentType: "text/plain", byteCount: -1 });
    assertSafeError(negative, 400, "VALIDATION_ERROR");
    assert.equal(negative.body.error.message, "byteCount must be an integer from 1 to 100MB");

    const missingPage = await reserve(USER_A, {
      name: "孤儿.txt",
      contentType: "text/plain",
      byteCount: 1,
      pageId: "missing-page-id",
    });
    assertSafeError(missingPage, 404, "NOT_FOUND");
    assert.deepEqual(fileIds(await workspace(USER_A)), before);

    const short = await reserve(USER_A, { name: "短.txt", contentType: "text/plain", byteCount: 4 });
    assert.equal(short.status, 201, short.text);
    const shortId = short.body.id;
    const longer = await send(USER_A, short.body.uploadPath, { method: "PUT", body: Buffer.from("hello") });
    assertSafeError(longer, 400, "VALIDATION_ERROR");
    assert.equal(longer.body.error.message, "File size does not match the declaration");
    assertSafeError(await content(USER_A, shortId), 404, "NOT_FOUND");
    const shortRow = fileRow(await workspace(USER_A), shortId);
    assert.equal(shortRow.objectPresent, false);
    assert.equal(shortRow.status, "pending");

    const pngAsPdf = await reserve(USER_A, { name: "假.pdf", contentType: "application/pdf", byteCount: PNG.byteLength });
    const pngAsPdfPut = await send(USER_A, pngAsPdf.body.uploadPath, { method: "PUT", body: PNG });
    assertSafeError(pngAsPdfPut, 400, "VALIDATION_ERROR");
    assert.equal(pngAsPdfPut.body.error.message, "File contents do not match its type");
    assertSafeError(await content(USER_A, pngAsPdf.body.id), 404, "NOT_FOUND");
    assert.equal(fileRow(await workspace(USER_A), pngAsPdf.body.id).objectPresent, false);

    const pdfAsPng = await reserve(USER_A, { name: "假.png", contentType: "image/png", byteCount: PDF.byteLength });
    const pdfAsPngPut = await send(USER_A, pdfAsPng.body.uploadPath, { method: "PUT", body: PDF });
    assertSafeError(pdfAsPngPut, 400, "VALIDATION_ERROR");
    assert.equal(pdfAsPngPut.body.error.message, "File contents do not match its type");
    assertSafeError(await content(USER_A, pdfAsPng.body.id), 404, "NOT_FOUND");
    assert.equal(fileRow(await workspace(USER_A), pdfAsPng.body.id).objectPresent, false);

    const mp3 = await reserve(USER_A, { name: "歌.mp3", contentType: "audio/mpeg", byteCount: ID3.byteLength });
    assertSafeError(mp3, 400, "VALIDATION_ERROR");
    assert.equal(mp3.body.error.message, "File type is not allowed");
    const mp4 = await reserve(USER_A, { name: "片.mp4", contentType: "video/mp4", byteCount: FTYP.byteLength });
    assertSafeError(mp4, 400, "VALIDATION_ERROR");
    assert.equal(mp4.body.error.message, "File type is not allowed");
    assertSafeError(await content(USER_A, "no-such-file"), 404, "NOT_FOUND");

    const id3Text = await reserve(USER_A, { name: "伪装.txt", contentType: "text/plain", byteCount: ID3.byteLength });
    const id3Put = await send(USER_A, id3Text.body.uploadPath, { method: "PUT", body: ID3 });
    assertSafeError(id3Put, 400, "VALIDATION_ERROR");
    assert.equal(id3Put.body.error.message, "File contents do not match its type");
    assertSafeError(await content(USER_A, id3Text.body.id), 404, "NOT_FOUND");
    assert.equal(fileRow(await workspace(USER_A), id3Text.body.id).objectPresent, false);

    const ftypText = await reserve(USER_A, { name: "片.txt", contentType: "text/plain", byteCount: FTYP.byteLength });
    const ftypPut = await send(USER_A, ftypText.body.uploadPath, { method: "PUT", body: FTYP });
    assertSafeError(ftypPut, 400, "VALIDATION_ERROR");
    assert.equal(ftypPut.body.error.message, "File contents do not match its type");
    assertSafeError(await content(USER_A, ftypText.body.id), 404, "NOT_FOUND");
    assert.equal(fileRow(await workspace(USER_A), ftypText.body.id).objectPresent, false);

    const svg = await reserve(USER_A, { name: "图.txt", contentType: "text/plain", byteCount: SVG.byteLength });
    const svgPut = await send(USER_A, svg.body.uploadPath, { method: "PUT", body: SVG });
    assertSafeError(svgPut, 400, "VALIDATION_ERROR");
    assert.equal(svgPut.body.error.message, "File contents do not match its type");
    assertSafeError(await content(USER_A, svg.body.id), 404, "NOT_FOUND");
    assert.equal(fileRow(await workspace(USER_A), svg.body.id).objectPresent, false);
    assert.equal(svgPut.text.includes("image/svg"), false);

    const html = await reserve(USER_A, { name: "页.txt", contentType: "text/plain", byteCount: HTML.byteLength });
    const htmlPut = await send(USER_A, html.body.uploadPath, { method: "PUT", body: HTML });
    assertSafeError(htmlPut, 400, "VALIDATION_ERROR");
    assert.equal(htmlPut.body.error.message, "File contents do not match its type");
    assertSafeError(await content(USER_A, html.body.id), 404, "NOT_FOUND");
    assert.equal(fileRow(await workspace(USER_A), html.body.id).objectPresent, false);
    assert.equal(htmlPut.text.includes("text/html"), false);

    const svgType = await reserve(USER_A, { name: "图.svg", contentType: "image/svg+xml", byteCount: SVG.byteLength });
    assertSafeError(svgType, 400, "VALIDATION_ERROR");
    assert.equal(svgType.body.error.message, "File type is not allowed");
    const htmlType = await reserve(USER_A, { name: "页.html", contentType: "text/html", byteCount: HTML.byteLength });
    assertSafeError(htmlType, 400, "VALIDATION_ERROR");
    assert.equal(htmlType.body.error.message, "File type is not allowed");
  });

  test("B 用 A 的文件 id 读、下载、删除和完成上传都是 404，A 的文件还在", async () => {
    const ready = await upload(USER_A, { name: "甲.txt", contentType: "text/plain" }, Buffer.from("alpha"));
    const pending = await reserve(USER_A, { name: "待传.txt", contentType: "text/plain", byteCount: 4 });
    assert.equal(pending.status, 201, pending.text);
    const posted = pending.body;

    assertSafeError(await send(USER_B, `/api/files/${ready.meta.id}`), 404, "NOT_FOUND");
    assertSafeError(await content(USER_B, ready.meta.id), 404, "NOT_FOUND");
    assertSafeError(await send(USER_B, `/api/files/${ready.meta.id}`, { method: "DELETE" }), 404, "NOT_FOUND");
    const stolen = await send(USER_B, posted.uploadPath, { method: "PUT", body: Buffer.from("beta") });
    assertSafeError(stolen, 404, "NOT_FOUND");
    assertNoObjectKey(stolen.text);

    const still = await content(USER_A, ready.meta.id);
    assert.deepEqual(Buffer.from(still.bytes), Buffer.from("alpha"));
    assert.equal(fileRow(await workspace(USER_A), ready.meta.id).objectPresent, true);
    assert.equal(fileRow(await workspace(USER_B), ready.meta.id), null);
    assert.equal(fileRow(await workspace(USER_A), posted.id).status, "pending");
    assert.equal(fileRow(await workspace(USER_A), posted.id).objectPresent, false);

    const finished = await send(USER_A, posted.uploadPath, { method: "PUT", body: Buffer.from("beta") });
    assert.equal(finished.status, 200, finished.text);
    assert.deepEqual(Buffer.from((await content(USER_A, posted.id)).bytes), Buffer.from("beta"));
  });

  test("页标题、段落、表格和文件名里的特征值能被搜到，垃圾箱里暂时没有", async () => {
    const page = await createPage(USER_A, { title: "特征值页" });
    const saved = await sendBlocks(USER_A, page.id, [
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
    const pendingId = pending.body.id;

    const { body: hits } = await search(USER_A, "特征值");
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

    const { body: short } = await search(USER_A, "特征");
    const shortIds = short.results.map((hit) => hit.id);
    assert.equal(shortIds.includes(page.id), true);
    assert.equal(shortIds.includes("blk-feat-p"), true);
    assert.equal(shortIds.includes("blk-feat-t"), true);
    assert.equal(shortIds.includes(named.meta.id), true);
    assert.equal(shortIds.includes(pendingId), false);

    const { body: theirs } = await search(USER_B, "特征值");
    const hidden = new Set([page.id, "blk-feat-p", "blk-feat-t", named.meta.id, pendingId]);
    assert.equal(theirs.results.some((hit) => hidden.has(hit.id)), false);
    assert.equal(theirs.results.some((hit) => `${hit.title}${hit.snippet}`.includes("特征值")), false);

    const trashed = await send(USER_A, `/api/pages/${page.id}`, { method: "DELETE" });
    assert.equal(trashed.status, 200, trashed.text);
    const { body: whileTrash } = await search(USER_A, "特征值");
    assert.equal(whileTrash.results.some((hit) => hidden.has(hit.id)), false);
    assert.equal(fileRow(await workspace(USER_A), named.meta.id).objectPresent, true);

    const restored = await send(USER_A, `/api/trash/${page.id}/restore`, { method: "POST" });
    assert.equal(restored.status, 200, restored.text);
    const { body: again } = await search(USER_A, "特征值");
    const againIds = again.results.map((hit) => hit.id);
    assert.equal(againIds.includes(page.id), true);
    assert.equal(againIds.includes("blk-feat-p"), true);
    assert.equal(againIds.includes("blk-feat-t"), true);
    assert.equal(againIds.includes(named.meta.id), true);

    const empty = await search(USER_A, "");
    assertSafeError(empty, 400, "VALIDATION_ERROR");
    assert.equal(empty.body.error.message, "Search query is empty");
    const missing = await send(USER_A, "/api/search");
    assertSafeError(missing, 400, "VALIDATION_ERROR");
    assert.equal(missing.body.error.message, "Search query is empty");
    const tooLong = await search(USER_A, "值".repeat(81));
    assertSafeError(tooLong, 400, "VALIDATION_ERROR");
    assert.equal(tooLong.body.error.message, "Search query is too long");

    const { body: injected } = await search(USER_A, "特征值\" OR \"page");
    assert.equal(injected.results.every((hit) => `${hit.title}\n${hit.snippet}`.includes("特征值\" OR \"page")), true);
    const { body: percents } = await search(USER_A, "%");
    assert.equal(percents.results.every((hit) => hit.title.includes("%") || hit.snippet.includes("%")), true);
  });

  test("06 只在历史中引用的附件仍受保护，手动和定时清理都保留关联页面", async () => {
    const time = Date.UTC(2026, 10, 1);
    const owner = await createPage(USER_A, { title: "附件宿主" }, clock(time));
    const page = await createPage(USER_A, { title: "历史引用" }, clock(time));
    const image = await upload(USER_A, { name: "历史.png", contentType: "image/png", pageId: owner.id }, PNG, clock(time));
    const pathName = `/api/pages/${page.id}`;
    assert.equal((await sendBlocks(USER_A, page.id, [block({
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
    assertSafeError(await send(USER_A, `/api/files/${image.meta.id}`, { method: "DELETE" }), 409, "CONFLICT");
    for (const id of [owner.id, page.id]) {
      assert.equal((await send(USER_A, `/api/pages/${id}`, { method: "DELETE", headers: clock(time) })).status, 200);
      assertSafeError(await send(USER_A, `/api/trash/${id}`, { method: "DELETE", headers: clock(time) }), 409, "CONFLICT");
    }
    const remaining = await send(USER_A, "/api/trash", { headers: clock(time + 31 * DAY) });
    assert.equal(remaining.status, 200, remaining.text);
    for (const id of [owner.id, page.id]) {
      assert.ok(remaining.body.pages.some((item) => item.id === id));
      assert.equal((await send(USER_A, `/api/trash/${id}/restore`, { method: "POST" })).status, 200);
    }
    assert.equal((await send(USER_A, pathName + `/snapshots/${snapshot.body.id}/restore`, { method: "POST" })).status, 200);
    assert.equal((await content(USER_A, image.meta.id)).status, 200);
  });

  test("图片块只能引用自己的 ready 图片，文件删了以后原来的引用还能再保存", async () => {
    const page = await createPage(USER_A, { title: "块引用" });
    const image = await upload(USER_A, { name: "块图.png", contentType: "image/png", pageId: page.id }, PNG);
    const imageBlock = block({
      id: "blk-file-img",
      type: "imageBlock",
      props: { fileId: image.meta.id, name: image.meta.name, contentType: "image/png" },
      content: null,
    });
    const saved = await sendBlocks(USER_A, page.id, [imageBlock]);
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.body.blocks[0].type, "imageBlock");
    assert.equal(saved.body.blocks[0].content, null);

    const lied = block({
      ...imageBlock,
      id: "blk-file-lie",
      sortKey: "a4",
      props: { fileId: image.meta.id, name: image.meta.name, contentType: "text/html" },
    });
    const wrongType = await sendBlocks(USER_A, page.id, [lied]);
    assertSafeError(wrongType, 400, "VALIDATION_ERROR");
    assert.equal(wrongType.body.error.message, "File reference is not allowed");

    const switched = block({
      ...imageBlock,
      type: "pdfBlock",
      baseVersion: 1,
    });
    const switchedResult = await sendBlocks(USER_A, page.id, [switched]);
    assertSafeError(switchedResult, 400, "VALIDATION_ERROR");
    assert.equal(switchedResult.body.error.message, "File reference is not allowed");
    const { body: stillImage } = await send(USER_A, `/api/pages/${page.id}/blocks`);
    assert.equal(stillImage.blocks.find((item) => item.id === "blk-file-img").type, "imageBlock");

    const pdfBlock = block({
      id: "blk-file-pdf",
      sortKey: "a1",
      type: "pdfBlock",
      props: { fileId: image.meta.id, name: image.meta.name, contentType: "image/png" },
      content: null,
    });
    const wrongKind = await sendBlocks(USER_A, page.id, [pdfBlock]);
    assertSafeError(wrongKind, 400, "VALIDATION_ERROR");
    assert.equal(wrongKind.body.error.message, "File reference is not allowed");

    const missing = block({
      id: "blk-file-miss",
      sortKey: "a2",
      type: "imageBlock",
      props: { fileId: "missing-file-id", name: "无.png", contentType: "image/png" },
      content: null,
    });
    assertSafeError(await sendBlocks(USER_A, page.id, [missing]), 400, "VALIDATION_ERROR");

    const planted = await sendBlocks(USER_A, page.id, [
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
    assertSafeError(await sendBlocks(USER_A, page.id, [promoted]), 400, "VALIDATION_ERROR");
    const { body: keptParagraph } = await send(USER_A, `/api/pages/${page.id}/blocks`);
    assert.equal(keptParagraph.blocks.find((item) => item.id === "blk-file-para").type, "paragraph");

    const { body: indexed } = await search(USER_A, image.meta.id);
    assert.equal(indexed.results.some((hit) => hit.id === "blk-file-img"), false);

    const removed = await send(USER_A, `/api/files/${image.meta.id}`, { method: "DELETE" });
    assertSafeError(removed, 409, "CONFLICT");
    assert.equal((await content(USER_A, image.meta.id)).status, 200);
    // Simulate a missing legacy attachment without bypassing the API guard in production.
    sql(`DELETE FROM files WHERE id = '${image.meta.id}'`);
    const again = block({ ...imageBlock, baseVersion: 1 });
    const kept = await sendBlocks(USER_A, page.id, [
      again,
      block({ id: "blk-file-note", sortKey: "a3", content: "文件已删仍可改这一页" }),
    ]);
    assert.equal(kept.status, 200, kept.text);
    const { body: listed } = await send(USER_A, `/api/pages/${page.id}/blocks`);
    const found = new Map(listed.blocks.map((item) => [item.id, item]));
    assert.equal(found.get("blk-file-img").props.fileId, image.meta.id);
    assert.equal(found.get("blk-file-note").content, "文件已删仍可改这一页");
    assertSafeError(await content(USER_A, image.meta.id), 404, "NOT_FOUND");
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
      const parsed = result.body;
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
    assert.equal(seen.includes(pending.body.id), false);
    const { body: mine } = await send(USER_A, "/api/files?pageSize=50");
    assert.equal(mine.files.some((file) => file.id === first.meta.id), false);
  });

  async function preparePutRace(t) {
    const now = Date.UTC(2026, 9, 24, 11);
    const fields = { name: "竞态.txt", contentType: "text/plain", byteCount: 4 };
    const created = await reserve(USER_A, fields, clock(now));
    assert.equal(created.status, 201, created.text);
    const { id, uploadPath } = created.body;

    // 与 HTTP 服务共用数据库和对象目录，只拦截当前 PUT 的存储操作。
    const db = openSqliteD1(sqlitePathOf(worker.persistDir));
    t.after(() => db.close());
    const store = createFsObjectStore(path.join(worker.persistDir, "blobs"));
    async function uploadWith(overrides) {
      const objects = { ...store, delete: t.mock.fn(store.delete), ...overrides };
      const handle = createTestHandler({
        db,
        objects,
        assets: { fetch: async () => new Response("Not found", { status: 404 }) },
      });
      const response = await handle(new Request(new URL(uploadPath, worker.origin), {
        method: "PUT",
        headers: { [USER_HEADER]: USER_A, ...clock(now) },
        body: "race",
      }));
      return { ...(await readResponse(response)), id, objects };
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
    assert.deepEqual(result.body, { error: { code: "CONFLICT", message: "Upload expired" } });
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
    assert.deepEqual(result.body, { error: { code: "CONFLICT", message: "Upload expired" } });
    assert.equal(fileRow(await workspace(USER_A), result.id), null);
  });

  test("PUT 回读对象缺失且槽位已过期，清理残留的 pending 行", async (t) => {
    const result = await putWithHeadRace(t, async ({ store, key, id }) => {
      await store.delete(key);
      sql(`UPDATE files SET expires_at = 0 WHERE id = '${id}'`);
      return store.get(key);
    });
    assertSafeError(result, 409, "CONFLICT");
    assert.equal(result.body.error.message, "Upload expired");
    assert.equal(fileRow(await workspace(USER_A), result.id), null);
  });

  test("PUT 回读对象缺失时，另一上传已完成则返回其元数据并保留字节", async (t) => {
    let completed;
    const result = await putWithHeadRace(t, async ({ store, key, now, uploadPath }) => {
      await store.delete(key);
      const missing = await store.get(key);
      assert.equal(missing, null);
      completed = await send(USER_A, uploadPath, { method: "PUT", body: "done", headers: clock(now) });
      assert.equal(completed.status, 200, completed.text);
      return missing;
    });
    assert.equal(result.status, 200, result.text);
    assert.deepEqual(result.body, completed.body);
    assert.equal((await content(USER_A, result.id)).text, "done");
  });

  test("PUT 回读对象缺失但槽位仍有效，返回冲突并保留 pending", async (t) => {
    const result = await putWithHeadRace(t, async ({ store, key }) => {
      await store.delete(key);
      return store.get(key);
    });
    assertSafeError(result, 409, "CONFLICT");
    assert.equal(result.body.error.message, "Upload content missing");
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
    assertSafeError(result, 404, "NOT_FOUND");
    assert.equal(fileRow(await workspace(USER_A), id), null);
    assertSafeError(await content(USER_A, id), 404, "NOT_FOUND");
  });

  test("已经传好的文件再次 PUT 不改字节，过期和坏签名也不会变成别人的文件", async () => {
    const note = await upload(USER_A, { name: "稳定.txt", contentType: "text/plain" }, Buffer.from("same"));
    const again = await send(USER_A, `/api/files/${note.meta.id}/content`, {
      method: "PUT",
      body: Buffer.from("same"),
    });
    assert.equal(again.status, 200, again.text);
    const swapped = await send(USER_A, `/api/files/${note.meta.id}/content`, {
      method: "PUT",
      body: Buffer.from("SWAP"),
    });
    assert.equal(swapped.status, 200, swapped.text);
    assert.deepEqual(Buffer.from((await content(USER_A, note.meta.id)).bytes), Buffer.from("same"));

    const origin = Date.UTC(2026, 9, 24, 8);
    const pending = await reserve(USER_A, { name: "会过期.txt", contentType: "text/plain", byteCount: 4 }, clock(origin));
    assert.equal(pending.status, 201, pending.text);
    const posted = pending.body;
    const late = await send(USER_A, posted.uploadPath, {
      method: "PUT",
      body: Buffer.from("late"),
      headers: clock(origin + PENDING_MS + 1),
    });
    assertSafeError(late, 409, "CONFLICT");
    assert.equal(late.body.error.message, "Upload expired");
    assert.equal(fileRow(await workspace(USER_A), posted.id), null);
    const replacement = await reserve(
      USER_A,
      { name: "补位.txt", contentType: "text/plain", byteCount: 4 },
      clock(origin + PENDING_MS + 1),
    );
    assert.equal(replacement.status, 201, replacement.text);

    const signed = await reserve(USER_A, { name: "签名.txt", contentType: "text/plain", byteCount: 4 });
    const slot = signed.body;
    const brokenPath = slot.uploadPath.replace(/sig=([^&]+)/, (_match, sig) => `sig=${sig.slice(0, -1)}x`);
    const bad = await send(USER_A, brokenPath, { method: "PUT", body: Buffer.from("nope") });
    assertSafeError(bad, 400, "VALIDATION_ERROR");
    assert.equal(bad.body.error.message, "Upload signature is invalid");
    assert.equal(fileRow(await workspace(USER_A), slot.id).status, "pending");
    assert.equal(fileRow(await workspace(USER_A), slot.id).objectPresent, false);
    const withAlgorithm = await send(USER_A, `${slot.uploadPath}&alg=none`, { method: "PUT", body: Buffer.from("good") });
    assert.equal(withAlgorithm.status, 200, withAlgorithm.text);
    assert.equal(withAlgorithm.body.contentType, "text/plain");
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
    const raceSlot = racing.body;
    const [finished, alongside] = await Promise.all([
      send(USER_A, raceSlot.uploadPath, { method: "PUT", body: Buffer.from("race"), headers: clock(raceAt) }),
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
      assertSafeError(finished, 409, "CONFLICT");
      assert.equal(raced, null);
      assertSafeError(await content(USER_A, raceSlot.id), 404, "NOT_FOUND");
    } else {
      assertSafeError(finished, 404, "NOT_FOUND");
      assert.equal(raced, null);
      assertSafeError(await content(USER_A, raceSlot.id), 404, "NOT_FOUND");
    }
  });

  test("彻底删除和 30 天清理会去掉文件行和对象，另一个用户的时钟清不掉", async () => {
    const origin = Date.UTC(2026, 9, 24, 9);
    const hardPage = await createPage(USER_A, { title: "马上清" }, clock(origin));
    const hardFile = await upload(
      USER_A,
      { name: "马上清.txt", contentType: "text/plain", pageId: hardPage.id },
      Buffer.from("gone"),
      clock(origin),
    );
    assert.equal(fileRow(await workspace(USER_A), hardFile.meta.id).objectPresent, true);
    assert.equal((await send(USER_A, `/api/pages/${hardPage.id}`, { method: "DELETE", headers: clock(origin) })).status, 200);
    const purged = await send(USER_A, `/api/trash/${hardPage.id}`, { method: "DELETE", headers: clock(origin) });
    assert.deepEqual(purged.body, { id: hardPage.id, deleted: true });
    assert.equal(fileRow(await workspace(USER_A), hardFile.meta.id), null);
    assertSafeError(await content(USER_A, hardFile.meta.id), 404, "NOT_FOUND");

    const stalePage = await createPage(USER_A, { title: "三十天后" }, clock(origin));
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
    assertSafeError(await send(USER_A, `/api/files/${staleFile.meta.id}`), 404, "NOT_FOUND");
    assertSafeError(await content(USER_A, staleFile.meta.id), 404, "NOT_FOUND");
  });

  test("额度按 ready 和未过期的 pending 一起算，并行申请只有一条能成功", async () => {
    const held = await upload(USER_A, { name: "占位.txt", contentType: "text/plain" }, Buffer.from("q"));
    const before = fileIds(await workspace(USER_A));
    sql(`UPDATE files SET byte_count = 0 WHERE user_id = 'usr_test_a' AND id != '${held.meta.id}'`);
    sql(`UPDATE files SET byte_count = ${QUOTA}, status = 'ready' WHERE user_id = 'usr_test_a' AND id = '${held.meta.id}'`);
    try {
      const denied = await reserve(USER_A, { name: "再要.txt", contentType: "text/plain", byteCount: 1 });
      assertSafeError(denied, 400, "VALIDATION_ERROR");
      assert.equal(denied.body.error.message, "Storage quota exceeded");
      assert.deepEqual(fileIds(await workspace(USER_A)), before);
    } finally {
      sql("UPDATE files SET byte_count = 1 WHERE user_id = 'usr_test_a'");
    }

    const anchor = await upload(USER_A, { name: "并行锚.txt", contentType: "text/plain" }, Buffer.from("p"));
    sql(`UPDATE files SET byte_count = 0 WHERE user_id = 'usr_test_a' AND id != '${anchor.meta.id}'`);
    sql(`UPDATE files SET byte_count = ${QUOTA - 10}, status = 'ready' WHERE user_id = 'usr_test_a' AND id = '${anchor.meta.id}'`);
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
      assert.equal(rejected[0].body.error.message, "Storage quota exceeded");
      const ids = fileIds(await workspace(USER_A));
      assert.equal(ids.includes(created[0].body.id), true);
      assert.equal(ids.filter((id) => id === created[0].body.id).length, 1);
      assert.equal(pair.filter((result) => result.status === 201).length, 1);
    } finally {
      sql("UPDATE files SET byte_count = 1 WHERE user_id = 'usr_test_a'");
    }

    const origin = Date.UTC(2026, 9, 24, 10);
    const pending = await reserve(
      USER_A,
      { name: "占满待传.txt", contentType: "text/plain", byteCount: 4 },
      clock(origin),
    );
    assert.equal(pending.status, 201, pending.text);
    const pendingId = pending.body.id;
    sql(`UPDATE files SET byte_count = 0 WHERE user_id = 'usr_test_a' AND id != '${pendingId}'`);
    sql(`UPDATE files SET byte_count = ${QUOTA} WHERE user_id = 'usr_test_a' AND id = '${pendingId}'`);
    try {
      const blocked = await reserve(
        USER_A,
        { name: "还早.txt", contentType: "text/plain", byteCount: 1 },
        clock(origin),
      );
      assertSafeError(blocked, 400, "VALIDATION_ERROR");
      assert.equal(blocked.body.error.message, "Storage quota exceeded");
      assert.equal(fileRow(await workspace(USER_A), pendingId).status, "pending");
      const freed = await reserve(
        USER_A,
        { name: "过期后.txt", contentType: "text/plain", byteCount: 1 },
        clock(origin + PENDING_MS + 1),
      );
      assert.equal(freed.status, 201, freed.text);
      assert.equal(fileRow(await workspace(USER_A), pendingId), null);
      assert.equal(fileIds(await workspace(USER_A)).includes(freed.body.id), true);
    } finally {
      sql("UPDATE files SET byte_count = 1 WHERE user_id = 'usr_test_a'");
    }
  });
});

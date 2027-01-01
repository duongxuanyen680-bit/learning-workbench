// 用 TypeScript 实现生成 core/src/domain/files_cases.json，供 Rust 单元测试核对。用法：node rust/cases/files.mjs
import { writeFileSync } from "node:fs";
import path from "node:path";
import { loadSource, root } from "../../scripts/repo.mjs";

const files = await loadSource("packages/domain/src/files.ts");

let seed = 11;
const random = (limit) => (seed = (seed * 1103515245 + 12345) % 2147483648) % limit;
const pick = (list) => list[random(list.length)];
const many = (count, make) => Array.from({ length: count }, make);

/** 成功写成 `[结果]`，拒绝写成错误文字。 */
function outcome(run) {
  try {
    return [run()];
  } catch (error) {
    return error.message;
  }
}

const letters = ["a", "b", "中", "文", "😀", " ", "%", "_", "\\", '"', "\n", "é", "\u{e000}"];
const word = (max) => many(random(max + 1), () => pick(letters)).join("");

const leaf = () => pick([null, true, 3, "s", { type: "text", text: word(4), styles: {} }, { text: 5 }, { text: "" }, { text: { text: "藏起来的" } }]);
const tree = (depth) => {
  if (depth > 2) return leaf();
  const roll = random(4);
  if (roll === 0) return many(random(4), () => tree(depth + 1));
  if (roll === 1) {
    const record = {};
    for (const key of many(random(4), () => pick(["content", "text", "rows", "cells", "2", "10", "a"]))) {
      record[key] = tree(depth + 1);
    }
    return record;
  }
  return leaf();
};
const extract = [
  "纯文字", "", null, 5, [], {},
  [{ type: "text", text: "甲" }, { type: "link", href: "/p/x", content: [{ type: "text", text: "乙" }] }],
  { type: "tableContent", rows: [{ cells: [[{ text: "a" }], [{ text: "b" }]] }] },
  { b: { text: "后" }, 10: { text: "十" }, 2: { text: "二" }, text: "自己" },
  ...many(150, () => tree(0)),
].map((content) => ({ content, text: files.extractBlockText(content) }));

const snippet = [
  ["", ""], ["abc", ""], ["", "a"], ["x".repeat(100), "y"], [`${"前".repeat(30)}针${"后".repeat(60)}`, "针"],
  [`${"😀".repeat(25)}ab${"😀".repeat(50)}`, "ab"], ["针在开头" + "x".repeat(90), "针"], ["短的针", "针"],
  ...many(120, () => {
    const needle = pick(["针", "ab", "😀x", "a"]);
    return [word(60) + (random(3) ? needle : "") + word(60), needle];
  }),
].map(([text, needle]) => ({ text, needle, snippet: files.searchSnippet(text, needle) }));

const types = [
  "application/pdf", "image/png", "image/jpeg", "image/gif", "image/webp",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/plain", "text/markdown", "text/html", "", "IMAGE/PNG",
];
const bytesOf = (text) => Array.from(new TextEncoder().encode(text));
const heads = [
  [], bytesOf("%PDF-1.7"), bytesOf("%PD"), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1], [0x89, 0x50, 0x4e, 0x47],
  [0xff, 0xd8, 0xff, 0xe0], [0xff, 0xd8], [0xff, 0xe0], [0xff, 0x1f], bytesOf("GIF87a.."), bytesOf("GIF89a"), bytesOf("GIF88a"),
  bytesOf("RIFF0000WEBPVP8 "), bytesOf("RIFF0000WAVE"), bytesOf("RIFF"), [0x50, 0x4b, 0x03, 0x04, 0], [0x50, 0x4b, 0x05, 0x06],
  bytesOf("ID3..."), bytesOf("....ftypisom"), bytesOf("....fty"), bytesOf("hello"), bytesOf("你好"), [0xe4, 0xbd], [0xc3, 0x28],
  ...["<svg", "<SVG x", "<html>", "<!DOCTYPE html>", "<!doctype", "<Script>", "<?xml ?>", "<sv", "< svg", "a<svg", "<p>"]
    .flatMap((tag) => [bytesOf(tag), bytesOf(` \n\t\u{3000}${tag}`)]),
  bytesOf("\u{feff}<svg"), bytesOf("\u{feff}\u{feff} <svg"), bytesOf("\u{85}<svg"),
];
const stored = types.flatMap((declared) =>
  heads
    .filter(() => declared.startsWith("text/") || random(4) === 0)
    .flatMap((head) => (declared.startsWith("text/") ? [true, random(4) !== 0] : [random(2) === 0]).map((textOk) => ({ declared, head, textOk }))),
);
for (const head of heads) for (const declared of types.slice(0, 9)) if (files.matchStoredType(declared, Uint8Array.from(head), true)) stored.push({ declared, head, textOk: true });
for (const item of stored) item.type = files.matchStoredType(item.declared, Uint8Array.from(item.head), item.textOk);

const names = [
  "a.pdf", "a.PDF", "a.b.Jpeg", ".pdf", "a/.pdf", "a\\.pdf", "..pdf", "a.", "a", "", "a.p/df", "dir.pdf/x", "笔记.MD", "x.markdown",
  "x.docx", "x.pptx", "x.xlsx", "x.txt", "x.exe", "x.png ", "x.gif", "x.webp", "x.jpg", "a.mar\u{212a}down", "😀.png", "a..png",
];
const upload = names.flatMap((name) =>
  ["", "image/png", "application/x-unknown"].map((declared) => ({ name, declared, type: files.uploadContentType(name, declared) })),
);

const disposition = types.map((type) => ({
  type,
  disposition: files.fileDisposition(type),
  text: files.isTextFileType(type),
  allowed: ["imageBlock", "pdfBlock", "fileBlock"].map((block) => files.fileReferenceAllowed(block, type)),
}));

const good = { name: "a.pdf", contentType: "application/pdf", byteCount: 10 };
const create = [
  null, [], "x", {}, { name: "a" }, good, { ...good, pageId: null }, { ...good, pageId: "p_1" }, { ...good, pageId: "" }, { ...good, pageId: 5 },
  { ...good, name: 5 }, { ...good, name: "" }, { ...good, name: "\u0000\n\u007f\u0085" }, { ...good, name: "a\u0000b\tc" },
  { ...good, name: "😀".repeat(200) }, { ...good, name: "a".repeat(201) }, { ...good, name: "", contentType: "x" },
  { ...good, contentType: "text/html" }, { ...good, contentType: 5, byteCount: -1 },
  ...[0, 1, -1, 1.5, "10", null, 104857600, 104857601, 2 ** 53, 1e300].map((byteCount) => ({ ...good, byteCount })),
  { ...good, byteCount: 0, pageId: "!" },
].map((body) => ({ body, result: outcome(() => files.parseFileCreate(body)) }));

const prop = { fileId: "f1", name: "a", contentType: "image/png" };
const props = [
  [prop, null], [prop, []], [prop, "x"], [{ ...prop, extra: 1 }, null], [{ fileId: "f1", name: "a" }, null], [{ ...prop, name: 1 }, null],
  [{ ...prop, fileId: "a b" }, null], [{ ...prop, fileId: 7 }, null], [{ fileId: "f1", name: "a", type: "x" }, null],
].map(([value, content]) => ({ props: value, content, result: outcome(() => files.fileBlockProps(value, content)) }));

const search = [
  null, "", "a", "中文", "%_", "\\", "abc", 'a"b', '"""', "😀😀", "😀😀😀", "a".repeat(80), "a".repeat(81), "😀".repeat(80), "😀".repeat(81),
].map((value) => ({ value, result: outcome(() => files.parseSearchQuery(value)) }));

const textPosts = [
  [null, ""], [null, "  \n\u{3000}"], [null, "内容"], ["", "x"], ["text/plain", "x"], ["Text/Plain; charset=utf-8", "x"], [" text/plain ", "x"],
  ["text/html", "x"], ["application/json", '{"failed":true}'], ["application/json;x", '{"failed":true,"failed":true}'],
  ["application/json", '{"failed":false}'], ["application/json", '{"failed":true,"a":1}'], ["application/json", "[true]"], ["application/json", "{"],
  ["application/json", '\u{feff}{"failed":true}'], ["application/json", '\u{feff}\u{feff}{"failed":true}'], [null, "\u{feff}x"], [null, "\u{feff}"],
  ["multipart/form-data", "x"],
].map(([contentType, text]) => [contentType, bytesOf(text)]);
textPosts.push([null, [0xc3, 0x28]], ["application/json", [0xff]], ["text/html", [0xff]]);
const fileText = textPosts.map(([contentType, bytes]) => ({
  contentType,
  bytes,
  result: outcome(() => files.parseFileTextPost(contentType, Uint8Array.from(bytes))),
}));

const groups = { extract, snippet, stored, upload, disposition, create, props, search, fileText };
writeFileSync(path.join(root, "rust/core/src/domain/files_cases.json"), `${JSON.stringify(groups)}\n`);

// 用 TypeScript 实现生成 core/src/domain/zip_cases.json，供 Rust 单元测试核对。用法：node rust/cases/zip.mjs
import { writeFileSync } from "node:fs";
import path from "node:path";
import { loadSource, root } from "../../scripts/repo.mjs";

const { storeZip, zipSafeSegment } = await loadSource("packages/domain/src/zip.ts");

let seed = 23;
const random = (limit) => (seed = (seed * 1103515245 + 12345) % 2147483648) % limit;
const pick = (list) => list[random(list.length)];
const many = (count, make) => Array.from({ length: count }, make);

const letters = ["a", "Z", "9", ".", ".", "..", "/", "\\", "../", "..\\", "_", "-", " ", "中", "😀", "\n", '"', "é"];
const names = [
  "", ".", "..", "...", "....", "../", "..\\..\\x", "..././a", "报告 2024.pdf", "a..b...c", "x".repeat(100), "中".repeat(90), "😀.txt",
  ...many(200, () => many(random(12), () => pick(letters)).join("")),
];
const segments = names.map((name) => ({ name, safe: zipSafeSegment(name) }));

const hex = (bytes) => Buffer.from(bytes).toString("hex");
const entry = () => ({
  name: pick(["导出说明.txt", "pages/a.md", "files/x/_", "", "中/😀.csv"]) + random(100),
  data: Uint8Array.from(many(pick([0, 1, 7, 64, 300]), () => random(256))),
});
const lists = [[], [{ name: "a", data: new Uint8Array() }], ...many(12, () => many(1 + random(6), entry))];
const archives = lists.map((entries) => ({
  entries: entries.map(({ name, data }) => ({ name, data: hex(data) })),
  zip: hex(storeZip(entries)),
}));

writeFileSync(path.join(root, "rust/core/src/domain/zip_cases.json"), `${JSON.stringify({ segments, archives })}\n`);

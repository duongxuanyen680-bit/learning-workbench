// 用 TypeScript 实现生成 core/src/domain/sort_key_cases.tsv，供 Rust 单元测试核对。用法：node rust/cases/sort-key.mjs
import { writeFileSync } from "node:fs";
import path from "node:path";
import { loadSource, root } from "../../scripts/repo.mjs";

const { sortKeyBetween } = await loadSource("packages/domain/src/sort-key.ts");

const cases = new Map();
function record(before, after) {
  let result = "!";
  try {
    result = sortKeyBetween(before, after);
  } catch {
    // "!" 表示拒绝。
  }
  cases.set(`${before ?? "-"}\t${after ?? "-"}`, result);
  return result;
}

const smallest = `A${"0".repeat(26)}`;
for (const [before, after] of [
  [null, null], ["a0", null], [null, "a0"], ["a0", "a1"], ["Zz", "a0"], ["az", null], ["zz", null], [`z${"z".repeat(26)}`, null],
  [null, `${smallest}1`], [null, smallest], ["a1", "a0"], ["a0", "a0"], ["a00", null], ["b", null], ["!", null], ["", "a0"],
  ["bzz", "c000"], [null, "Zz"], [null, "Z0"], ["a0V", "a0W"], ["a0", "a0V"],
]) record(before, after);

let seed = 7;
const random = (limit) => (seed = (seed * 1103515245 + 12345) % 2147483648) % limit;
const keys = ["a0"];
for (let round = 0; round < 600; round += 1) {
  const sorted = [...new Set(keys)].sort();
  const at = random(sorted.length + 1);
  const key = record(at ? sorted[at - 1] : null, sorted[at] ?? null);
  if (key !== "!") keys.push(key);
  if (round % 7 === 0) record(sorted[random(sorted.length)], sorted[random(sorted.length)]);
}
let low = "a0";
let high = "a1";
for (let round = 0; round < 40; round += 1) {
  const key = record(low, high);
  if (round % 3) high = key;
  else low = key;
}

const lines = Array.from(cases, ([pair, result]) => `${pair}\t${result}\n`);
writeFileSync(path.join(root, "rust/core/src/domain/sort_key_cases.tsv"), lines.join(""));

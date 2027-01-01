// 表格规则对照数据生成器共用的部分：固定种子的随机数，记录结果或错误文字，写出文件。
import { writeFileSync } from "node:fs";
import path from "node:path";
import { root } from "../../scripts/repo.mjs";

export function seeded(seed) {
  let state = seed;
  const random = (limit) => (state = (state * 48271) % 2147483647) % limit;
  const pick = (items) => items[random(items.length)];
  return { random, pick };
}

/** run 的结果写成 ok（JSON 文字），拒绝写成 error（错误文字）。 */
export function outcome(run) {
  try {
    return { ok: JSON.stringify(run()) };
  } catch (error) {
    if (error.name !== "ValidationError") {
      throw error;
    }
    return { error: error.message };
  }
}

export function writeCases(name, cases) {
  const body = Object.entries(cases)
    .map(([key, value]) => {
      const text = Array.isArray(value) ? `[\n${value.map((item) => JSON.stringify(item)).join(",\n")}\n]` : JSON.stringify(value);
      return `${JSON.stringify(key)}:${text}`;
    })
    .join(",\n");
  writeFileSync(path.join(root, `rust/core/src/domain/${name}_cases.json`), `{\n${body}\n}\n`);
}

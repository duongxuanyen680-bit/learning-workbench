// 用 TypeScript 实现生成 desktop/src/kaoyan/actions_cases.json，核对写回请求的边界校验。用法：node rust/cases/kaoyan-actions.mjs
// ok 为 true 表示请求体原样通过。
import { writeFileSync } from "node:fs";
import path from "node:path";
import { loadSource, root } from "../../scripts/repo.mjs";

const { parseActionRequest } = await loadSource("apps/desktop/src/kaoyan-actions.ts");

const cases = new Map();
function record(segment, body) {
  const text = JSON.stringify(body);
  const result = parseActionRequest(segment, JSON.parse(text));
  const outcome = result.ok
    ? { ok: JSON.stringify(result.body) === text ? true : JSON.stringify(result.body) }
    : { status: result.status, code: result.code, message: result.message };
  cases.set(`${segment} ${text}`, { segment, body: JSON.parse(text), ...outcome });
}

const word = { word: "obscure", result: "uncertain", session_id: "ui-1", phase: "first" };
const entry = { word: "tentative", meaning: "试探性的", pos: "adj." };
const feedback = { id: "Q1", rating: "模糊", complete: true, expected_version: 2 };
const templates = {
  "vocab-grade": { records: [word] },
  "vocab-upsert": { records: [entry] },
  "major-feedback": { date: "2026-12-25", batch_id: "b1", plan_id: "p1", entries: [feedback] },
  "reading-redo": { exam: "en2", year: "2024", module: "新题型", unit: "新题型", variant: "多项对应", item: 41, status: "重做已对" },
  "politics-upsert": { records: [{ confirmed: true, batch_id: "x" }] },
  "math-manifest": { manifest: { protocol: "v3" } },
  "weekly-build": { now: "2026-12-25" },
};

// 手挑的边界值。
const values = [
  null, true, false, 0, 1, -1, 1.5, 2024, 41.0, 9007199254740991, 9007199254740992, 1e21,
  "", " ", "\u3000", "\ufeff", "\u0085", "x", "2026-12-25", "2026-1-5", "２０２６-12-25", "2026-12-25\n",
  "en1", "待确认", "阅读", "未重做", "重做已对 ", [], [null], [1], {}, { a: 1 },
];
for (const segment of Object.keys(templates)) {
  for (const body of [null, 1, "x", [], {}]) record(segment, body);
  const template = templates[segment];
  record(segment, template);
  record(segment, { ...template, operation: { requestId: "r" }, extra: 1 });
  for (const key of Object.keys(template)) {
    const { [key]: _, ...rest } = template;
    record(segment, rest);
    for (const value of values) record(segment, { ...template, [key]: value });
  }
  const list = template.records ? "records" : template.entries ? "entries" : null;
  if (!list) continue;
  const item = template[list][0];
  for (const key of [...Object.keys(item), "answer", "meaning", "source", "note", "__proto__x"]) {
    const { [key]: _, ...rest } = item;
    record(segment, { ...template, [list]: [rest] });
    for (const value of [null, true, 1, 1.5, " ", "y", {}]) record(segment, { ...template, [list]: [{ ...item, [key]: value }] });
  }
  record(segment, { ...template, [list]: [item, null] });
  record(segment, { ...template, [list]: [item, { ...item, extra: "1" }] });
  record(segment, { ...template, [list]: [{ ...item, confirmed: false }, "x"] });
}
for (const segment of ["", "nope", "toString", "__proto__", "Vocab-Grade", "vocab-grade/"]) record(segment, {});
for (const size of [500, 501]) record("vocab-upsert", { records: Array.from({ length: size }, () => ({ word: "a", meaning: "b" })) });

// 固定种子的随机组合：同时错两处时核对检查次序。
let seed = 20261225;
const random = (limit) => (seed = (seed * 48271) % 2147483647) % limit;
const pick = (items) => items[random(items.length)];
for (let round = 0; round < 300; round += 1) {
  const segment = pick(Object.keys(templates));
  const body = structuredClone(templates[segment]);
  for (let change = 0; change <= random(3); change += 1) {
    const list = body.records ?? body.entries;
    const target = Array.isArray(list) && list.length && list[0] && typeof list[0] === "object" && random(2) ? pick(list.filter((x) => x && typeof x === "object")) : body;
    const key = pick([...Object.keys(target), "plan_id", "variant", "exam", "now", "confirmed", "phase"]);
    if (random(4) === 0) delete target[key];
    else target[key] = pick(values);
  }
  record(segment, body);
}

// 500 项的两个大例子单独一行也只占几十 KB。
const lines = Array.from(cases.values(), (item) => JSON.stringify(item));
writeFileSync(path.join(root, "rust/desktop/src/kaoyan/actions_cases.json"), `{"cases":[\n${lines.join(",\n")}\n]}\n`);
console.log(lines.length, "cases");

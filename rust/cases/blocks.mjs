// 用 TypeScript 实现生成 core/src/domain/blocks_cases.json，供 Rust 单元测试核对。用法：node rust/cases/blocks.mjs
import { writeFileSync } from "node:fs";
import path from "node:path";
import { loadSource, root } from "../../scripts/repo.mjs";

const blocks = await loadSource("packages/domain/src/blocks.ts");

let seed = 23;
const random = (limit) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return Math.floor((seed / 2147483648) * limit);
};
const pick = (list) => list[random(list.length)];
const many = (count, make) => Array.from({ length: count }, make);

const refusal = (error) => `${error.name === "ConflictError" ? "conflict" : "invalid"}:${error.message}`;
function run(work) {
  try {
    return work();
  } catch (error) {
    return refusal(error);
  }
}

const block = (extra = {}) => ({ id: "b1", parentBlockId: null, sortKey: "a0", type: "paragraph", props: {}, content: [], baseVersion: null, ...extra });
const without = (key) => {
  const value = block();
  delete value[key];
  return value;
};
const deep = (levels) => (levels === 0 ? 1 : [deep(levels - 1)]);
const diff = (upserts = [], deletes = []) => ({ upserts, deletes });
const file = { fileId: "f1", name: "a.png", contentType: "image/png" };

const parse = [
  null, [], "x", {}, { upserts: [] }, { upserts: {}, deletes: [] }, diff(),
  ...[null, 5, [], {}].map((item) => diff([item])),
  ...["id", "parentBlockId", "sortKey", "type", "props", "content", "baseVersion"].map((key) => diff([without(key)])),
  ...[
    { id: "a b" }, { id: "" }, { id: 7 }, { id: "x".repeat(81) }, { parentBlockId: "p1" }, { parentBlockId: "" }, { parentBlockId: 1 },
    { sortKey: "" }, { sortKey: "a00" }, { sortKey: 1 }, { sortKey: "Zz" }, { type: "video" }, { type: 5 }, { props: [] }, { props: null },
    { content: null }, { content: "字\u0000😀\u2028</script>" }, { content: [1e21, 1e-7, -0, 0.1, 100, 12345678901234567890] },
    { props: { z: 1, 10: 2, 2: 3, a: { b: [] } }, content: { y: 1, 1: 2 } },
    { content: deep(31) }, { content: deep(32) }, { props: { a: deep(30) } }, { props: { a: deep(31) } },
    { baseVersion: 0 }, { baseVersion: 3 }, { baseVersion: -1 }, { baseVersion: 1.5 }, { baseVersion: "1" }, { baseVersion: 2 ** 53 },
    { type: "imageBlock", props: file, content: null }, { type: "pdfBlock", props: file }, { type: "fileBlock", props: { ...file, extra: 1 }, content: null },
    { type: "imageBlock", props: { contentType: "x", name: "n", fileId: "f1" }, content: null }, { type: "fileBlock", props: {}, content: null },
    { type: "databaseBlock", props: { databaseId: "d1" }, content: null }, { type: "databaseBlock", props: { databaseId: "d1" }, content: [] },
    { type: "databaseBlock", props: { databaseId: 1 }, content: null }, { type: "databaseBlock", props: { databaseId: "d 1" }, content: null },
    { type: "databaseBlock", props: { databaseId: "d1", x: 1 }, content: null }, { type: "column", props: {}, content: null },
    { type: "columnList", props: {}, content: null }, { type: "columnList", props: { a: 1 }, content: null }, { type: "column", props: {}, content: [] },
    { type: "column", props: {}, content: null, baseVersion: undefined, sortKey: "bad!" },
  ].map((extra) => diff([block(extra)])),
  diff([], [{ id: "a", baseVersion: 1 }]),
  diff([], [null]), diff([], [{ id: "!" }]), diff([], [{ id: "a" }]), diff([], [{ id: "a", baseVersion: null }]),
  diff([block()], [{ id: "b1", baseVersion: 1 }]), diff([block(), block()]), diff([], [{ id: "a", baseVersion: 1 }, { id: "a", baseVersion: 2 }]),
  diff([block({ id: "!" })], [null]), diff([block(), block({ sortKey: "" })]),
].flatMap((body, index) =>
  (index === 0 ? [false, true] : [index % 2 === 0]).map((atomic) => ({
    body,
    atomic,
    result: run(() => blocks.parseBlockDiff(body, atomic)),
  })),
);
for (const atomic of [false, true]) {
  const body = diff(many(atomic ? 0 : 51, (_, index) => block({ id: `b${index}` })));
  if (!atomic) parse.push({ body, atomic, result: run(() => blocks.parseBlockDiff(body, atomic)) });
}

const mention = (pageId) => ({ type: "pageMention", props: { pageId } });
const content = [
  null, "文字", 5, [], {}, { props: {} }, { content: null }, { props: [], content: 1 }, { props: null, content: 1 },
  { props: { a: 1 }, content: [mention("p1")], extra: mention("p2") }, { content: [mention("p1")], props: { ref: mention("p3") } },
  [mention("p1"), mention("p2"), mention("p1"), mention(""), mention(5), mention(null)],
  { type: "pageMention", props: [] }, { type: "pageMention" }, { type: "link", props: { pageId: "p1" } },
  { type: "pageMention", props: { pageId: "outer", child: mention("inner") }, 2: mention("two") },
].map((stored) => ({ stored, mentions: blocks.mentionPageIds(stored), read: blocks.readBlockContent(stored) }));

const row = (id, parentBlockId = null, extra = {}) => ({ id, parentBlockId, type: "paragraph", version: 1, deleted: false, ...extra });
const up = (id, parentBlockId = null, extra = {}) => block({ id, parentBlockId, ...extra });
const gone = (id, baseVersion = 1) => ({ id, baseVersion });
const layout = (type, id, parent, extra = {}) => up(id, parent, { type, content: null, ...extra });
const tree = [row("a"), row("b", "a"), row("c", "b"), row("d")];
const columns = [row("L", null, { type: "columnList" }), row("L1", "L", { type: "column" }), row("L2", "L", { type: "column" }), row("p", "L1")];

const hand = [
  [[], [], diff([up("a")])],
  [[], ["a"], diff([up("a")])],
  [[row("a")], [], diff([], [gone("zz")])],
  [[row("a")], ["zz"], diff([], [gone("zz")])],
  [[row("a")], [], diff([up("a", null, { baseVersion: 2 })], [gone("zz")])],
  [[row("a", null, { deleted: true })], [], diff([], [gone("a")])],
  [[row("a")], [], diff([], [gone("a", 2)])],
  [[row("a")], [], diff([up("a")])],
  [[row("a")], [], diff([up("a", null, { baseVersion: 1 })])],
  [[], [], diff([up("a", null, { baseVersion: 1 })])],
  [[row("a", null, { deleted: true, version: 4 })], [], diff([up("a")])],
  [[row("a", null, { deleted: true, version: 4 })], [], diff([up("a", null, { baseVersion: 4 })])],
  [tree, [], diff([], [gone("a")])],
  [tree, [], diff([], [gone("c"), gone("b"), gone("a"), gone("d")])],
  [tree, [], diff([], [gone("a"), gone("c")])],
  [tree, [], diff([up("b", null, { baseVersion: 1 })], [gone("a")])],
  [tree, [], diff([up("a", "c", { baseVersion: 1 })])],
  [tree, [], diff([up("a", "a", { baseVersion: 1 })])],
  [tree, [], diff([up("b", "d", { baseVersion: 1 }), up("d", "c", { baseVersion: 1 })])],
  [tree, [], diff([up("e", "zz")])],
  [tree, [], diff([up("e", "a")], [gone("a")])],
  [[row("x", "y"), row("y", "x")], [], diff([], [gone("x")])],
  [[], [], diff([layout("columnList", "L", null), layout("column", "L1", "L"), layout("column", "L2", "L")])],
  [[], [], diff([layout("columnList", "L", null), layout("column", "L1", "L")])],
  [[], [], diff([layout("columnList", "L", null), ...[1, 2, 3, 4].map((n) => layout("column", `L${n}`, "L"))])],
  [[], [], diff([layout("columnList", "L", null), layout("column", "L1", "L"), up("p", "L")])],
  [[], [], diff([layout("column", "L1", null)])],
  [[row("a")], [], diff([layout("column", "L1", "a")])],
  [columns, [], diff([up("p", "L2", { baseVersion: 1 })])],
  [columns, [], diff([], [gone("L2")])],
  [columns, [], diff([], [gone("L"), gone("L1"), gone("L2"), gone("p")])],
  [columns, [], diff([layout("columnList", "M", "L1"), layout("column", "M1", "M"), layout("column", "M2", "M")])],
  [columns, [], diff([layout("columnList", "M", "p"), layout("column", "M1", "M"), layout("column", "M2", "M")])],
  [columns, [], diff([layout("columnList", "M", null), layout("column", "M1", "M"), layout("column", "L2", "M", { baseVersion: 1 })])],
  [columns, [], diff([layout("column", "L3", "L")])],
];

// 随机页面和随机改动：移动、删除、恢复、成环、分栏都会碰到。
const generated = many(225, () => {
  const ids = many(2 + random(6), (_, index) => `n${index}`);
  const types = ["paragraph", "paragraph", "paragraph", "columnList", "column"];
  const existing = ids
    .filter(() => random(4) !== 0)
    .map((id, index, all) =>
      row(id, index && random(2) ? all[random(index)] : null, { type: pick(types), version: 1 + random(3), deleted: random(7) === 0 }),
    );
  const upserts = [];
  const deletes = [];
  for (const id of ids) {
    const stored = existing.find((item) => item.id === id);
    const roll = random(6);
    const version = !stored || stored.deleted ? null : stored.version;
    const baseVersion = random(12) === 0 ? 7 : version;
    if (roll === 0 && stored) deletes.push(gone(id, baseVersion ?? 1));
    else if (roll < 4) {
      const type = random(3) ? (stored?.type ?? "paragraph") : pick(types);
      const parentBlockId = random(2) ? (stored?.parentBlockId ?? null) : pick([null, ...ids]);
      upserts.push(up(id, parentBlockId, { type, content: type.startsWith("column") ? null : [], baseVersion }));
    }
  }
  if (upserts.length + deletes.length === 0) upserts.push(up("fresh", null));
  return [existing, random(15) === 0 ? ["n1"] : [], diff(upserts, deletes)];
});

const plan = [...hand, ...generated].map(([existing, foreign, value]) => {
  const parsed = blocks.parseBlockDiff(value, true);
  const planned = run(() => blocks.planBlockDiff(existing, new Set(foreign), parsed));
  const result =
    planned === null || typeof planned === "string"
      ? planned
      : {
          upserts: planned.upserts.map(({ id, previousVersion, version, restore }) => ({ id, previousVersion, version, restore: restore === true })),
          deletes: planned.deletes,
        };
  return { existing, foreign, diff: value, result };
});

writeFileSync(path.join(root, "rust/core/src/domain/blocks_cases.json"), `${JSON.stringify({ parse, content, plan })}\n`);

const tally = new Map();
for (const { result } of plan) {
  const key = typeof result === "string" ? result : result === null ? "null" : "planned";
  tally.set(key, (tally.get(key) ?? 0) + 1);
}
console.log(Object.fromEntries(tally));

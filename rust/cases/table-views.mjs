// 生成 core/src/domain/views_cases.json 和 databases_cases.json。用法：node rust/cases/table-views.mjs
import { loadSource } from "../../scripts/repo.mjs";
import { outcome, seeded, writeCases } from "./table-cases.mjs";

const { PROPERTY_TYPES, propertyRule } = await loadSource("packages/domain/src/properties.ts");
const { parseViewConfig, readViewConfig, viewJson, viewWithoutProperty } = await loadSource("packages/domain/src/views.ts");
const { parseDatabaseCreate, parseRowCreate, parseIdempotencyKey } = await loadSource("packages/domain/src/databases.ts");
const { random, pick } = seeded(41);

const options = [{ id: "o1", name: "甲" }, { id: "o2", name: "乙" }];
const properties = PROPERTY_TYPES.map((type) => ({
  id: `p_${type}`,
  name: type,
  type,
  options: ["select", "multi_select", "status"].includes(type) ? options : [],
}));
const ids = [...properties.map((property) => property.id), "p_none", "bad id", "", 3, null, undefined];
const operators = [
  ...new Set(PROPERTY_TYPES.flatMap((type) => Object.keys(propertyRule(type).operators))),
  "nope", "constructor", "toString", "__proto__", "valueOf", "hasOwnProperty", "", 1,
];
const values = [
  "x", "", "中", "a\nb", "o1", "o9", "2026-07-29", "2026-02-30", 0, -0, 1.5, 1e15, 1e16, true, false, null, [], {},
  "a".repeat(2000), "a".repeat(2001),
];

const leaf = () => {
  const type = pick(PROPERTY_TYPES);
  const [operator, kind] = pick(Object.entries(propertyRule(type).operators));
  const value = { text: pick(["x", "中文", "a\"b", "😀"]), number: pick([0, -0, 2.5, 1e-7]), option: pick(["o1", "o2"]), date: "2026-07-29", boolean: random(2) === 0 }[kind];
  return { operator, ...(kind === "none" ? {} : { value }), propertyId: `p_${type}` };
};
const group = (depth) => ({
  items: Array.from({ length: 1 + random(3) }, () => (depth < 3 && random(3) === 0 ? group(depth + 1) : leaf())),
  op: pick(["and", "or"]),
});
const wild = () => {
  const body = { propertyId: pick(ids), operator: pick(operators) };
  if (random(4) !== 0) {
    body.value = pick(values);
  }
  return body;
};
const valid = () => {
  const body = {
    sorts: Array.from({ length: random(3) }, () => ({ direction: pick(["asc", "desc"]), propertyId: `p_${pick(PROPERTY_TYPES)}`, extra: 1 })),
    filters: Array.from({ length: random(3) }, leaf),
  };
  if (random(2) === 0) body.filter = random(4) === 0 ? null : group(1);
  if (random(2) === 0) body.datePropertyId = pick(["p_date", null]);
  if (random(2) === 0) body.coverPropertyId = pick(["p_file", null]);
  if (random(2) === 0) body.groupPropertyId = pick(["p_select", "p_status", null]);
  if (random(2) === 0) body.type = pick(["table", "board", "list", "gallery", "calendar"]);
  return body;
};

const empty = { filters: [], sorts: [] };
const nested = (depth) => (depth === 0 ? leaf() : { op: "and", items: [nested(depth - 1)] });
const leaves = (count) => Array.from({ length: count }, () => ({ propertyId: "p_text", operator: "is_empty" }));
const inputs = [
  null, 1, "x", [], {}, { filters: [] }, { sorts: [] }, { filters: {}, sorts: [] }, empty, { ...empty, extra: 1 },
  { filters: [1], sorts: [] }, { filters: [], sorts: [1] }, { filters: [{}], sorts: [] }, { filters: [{ operator: "x" }], sorts: [] },
  { filters: [], sorts: [{}] }, { filters: [], sorts: [{ propertyId: "p_text" }] }, { filters: [], sorts: [{ propertyId: "p_none", direction: "asc" }] },
  ...["board", "x", 1, null].map((type) => ({ ...empty, type })),
  ...["groupPropertyId", "coverPropertyId", "datePropertyId"].flatMap((key) => ids.map((id) => ({ ...empty, [key]: id }))),
  ...[null, 1, {}, { op: "and" }, { op: "x", items: leaves(1) }, { op: "and", items: [] }, { op: "and", items: [1] }, { op: "and", items: {} }, { op: "and", items: [{ items: [] }] }, { op: "and", items: [{ op: "or" }] }]
    .map((filter) => ({ ...empty, filter })),
  ...[1, 2, 3, 4].map((depth) => ({ ...empty, filter: nested(depth) })),
  ...[29, 30].map((count) => ({ ...empty, filter: { op: "or", items: leaves(count) } })),
  { ...empty, filter: { op: "and", items: [{ op: "and", items: leaves(14) }, { op: "and", items: leaves(15) }] } },
  { filters: [{ propertyId: "p_text", operator: "equals", value: "中".repeat(2000) }], sorts: [] },
  ...[3, 4].map((count) => ({ filters: Array.from({ length: count }, () => ({ propertyId: "p_text", operator: "equals", value: "中".repeat(700) })), sorts: [] })),
  ...["select", "multi_select", "status", "text", "number", "relation"].flatMap((type) =>
    ["constructor", "__proto__", "toString"].flatMap((operator) => [
      { filters: [{ propertyId: `p_${type}`, operator, value: "o1" }], sorts: [] },
      { filters: [{ propertyId: `p_${type}`, operator }], sorts: [] },
    ]),
  ),
  ...Array.from({ length: 110 }, () => ({ filters: [wild()], sorts: [] })),
  ...Array.from({ length: 60 }, valid),
];

// 输入先过一遍 JSON，值为 undefined 的键两边都看不到。
const wire = (value) => JSON.parse(JSON.stringify(value));
const parse = inputs.map(wire).map((input) => ({ input: JSON.stringify(input), ...outcome(() => JSON.parse(viewJson(parseViewConfig(input, properties)))) }));
const read = [null, {}, empty, { filters: [], sorts: [], type: "board" }, { filters: [{ propertyId: "p_none", operator: "is_empty" }], sorts: [], type: "board" }].map((input) => ({
  input: JSON.stringify(input),
  ok: viewJson(readViewConfig(input, properties)),
}));
const without = [];
while (without.length < 60) {
  const input = valid();
  const used = [...input.filters, ...input.sorts].map((item) => item.propertyId);
  const id = pick([...used, "p_text", "p_date", "p_file", "p_select", "p_number"]);
  without.push({ input: JSON.stringify(input), id, ok: viewJson(viewWithoutProperty(parseViewConfig(input, properties), id)) });
}
writeCases("views", { properties, parse, read, without });

const pageIds = ["pg_1", "bad id", "", 5, null, undefined];
const create = [
  null, [], "x", {},
  ...["page", "inline", "row", 1, undefined].flatMap((placement) => pageIds.map((pageId) => ({ placement, pageId }))),
].map(wire).map((input) => ({ input: JSON.stringify(input), ...outcome(() => parseDatabaseCreate(input)) }));
const row = [
  null, 1, [], {}, { templateId: "t1" },
  ...["题", "", 1, null, "长".repeat(200), "长".repeat(201), "😀".repeat(200)].flatMap((title) =>
    [undefined, null, "t1", "bad id", 1].map((templateId) => ({ title, templateId })),
  ),
].map(wire).map((input) => ({ input: JSON.stringify(input), ...outcome(() => parseRowCreate(input)) }));
const key = [null, "", "a", "A-_9", "a b", "中", "k".repeat(80), "k".repeat(81), "a\n"].map((input) => ({
  input: JSON.stringify(input),
  ...outcome(() => parseIdempotencyKey(input)),
}));
writeCases("databases", { create, row, key });

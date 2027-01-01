// 生成 core/src/domain/properties_cases.json。用法：node rust/cases/properties.mjs
import { loadSource } from "../../scripts/repo.mjs";
import { outcome, seeded, writeCases } from "./table-cases.mjs";

const { PROPERTY_TYPES, ROLLUP_FNS, parsePropertyCreate, parsePropertyPatch, propertyConfigJson, propertyRule, readPropertyConfig } =
  await loadSource("packages/domain/src/properties.ts");
const { random, pick } = seeded(11);

const names = ["甲", "a".repeat(80), "a".repeat(81), "😀".repeat(80), "😀".repeat(81), "", "x\u0007", "x\u0085", " ", 3, null];
const ids = ["r1", "a_b-C9", "x".repeat(80), "x".repeat(81), "", "a b", "é", 5, null];
const drafts = [
  { name: "甲" },
  { name: "乙", group: "todo" },
  { name: "丙", group: "done", id: "o1" },
  { name: "丁", id: null },
  { name: "戊", id: "bad id" },
  { name: "己", group: null },
  { name: "庚", group: "later", extra: 1 },
  { name: "" },
  { id: "o2" },
  "x",
  null,
];
const relations = [
  { targetDatabaseId: "d1", twoWay: true },
  { twoWay: false, targetDatabaseId: "d2" },
  { twoWay: false },
  { twoWay: "no", targetDatabaseId: "d1" },
  { targetDatabaseId: "bad id", twoWay: true },
  { targetDatabaseId: "d1", twoWay: true, reversePropertyId: null },
  [],
  null,
];
const rollups = [
  { relationPropertyId: "p1", targetPropertyId: null, fn: "count" },
  { relationPropertyId: "p1", fn: "count" },
  { relationPropertyId: "p1", targetPropertyId: "p2", fn: "count" },
  { fn: "sum", targetPropertyId: "p2", relationPropertyId: "p1" },
  { relationPropertyId: "p1", targetPropertyId: null, fn: "max" },
  { relationPropertyId: "p1", targetPropertyId: "p2", fn: "median" },
  { relationPropertyId: "bad id", targetPropertyId: "p2", fn: "min" },
  { relationPropertyId: "p1", targetPropertyId: "p2", fn: "min", more: true },
  null,
];
const formulas = [{ source: "1 + 2" }, { source: "" }, { source: 3 }, { source: "a", x: 1 }, {}, null, "1"];

const maybe = (body, key, values, chance) => {
  if (random(chance) === 0) {
    body[key] = pick(values);
  }
};

const optionList = () => (random(4) === 0 ? pick([null, {}, "x", []]) : Array.from({ length: random(3) }, () => pick(drafts)));

const body = (withType) => {
  const value = {};
  if (withType) {
    value.type = random(12) === 0 ? pick(["nope", 1, null, undefined]) : pick(PROPERTY_TYPES);
  }
  maybe(value, "name", names, withType ? 1 : 2);
  if (withType && random(3) !== 0) {
    value.name = "列";
  }
  if (random(3) === 0) {
    value.options = optionList();
  }
  maybe(value, "relation", relations, value.type === "relation" || !withType ? 2 : 12);
  maybe(value, "rollup", rollups, value.type === "rollup" || !withType ? 2 : 12);
  maybe(value, "formula", formulas, value.type === "formula" || !withType ? 2 : 12);
  return value;
};

const create = [null, [], "x", {}, { type: "select", name: "s", options: Array.from({ length: 101 }, () => ({ name: "o" })) }];
for (const relation of relations) create.push({ type: "relation", name: "r", relation });
for (const rollup of rollups) create.push({ type: "rollup", name: "r", rollup });
for (const formula of formulas) create.push({ type: "formula", name: "f", formula });
for (const name of names) create.push({ type: "text", name });
for (const draft of drafts) create.push({ type: "select", name: "s", options: [draft] }, { type: "status", name: "s", options: [draft] });
for (let index = 0; index < 260; index += 1) create.push(body(true));

const patch = [];
for (const type of PROPERTY_TYPES) {
  patch.push([type, { name: "新名" }], [type, {}], [type, { options: [] }], [type, { options: null }]);
}
for (const draft of drafts) patch.push(["select", { options: [draft] }], ["status", { options: [draft] }]);
for (const relation of [...relations, { twoWay: true }]) patch.push(["relation", { relation }]);
for (const rollup of rollups) patch.push(["rollup", { rollup }]);
for (const formula of formulas) patch.push(["formula", { formula }]);
patch.push(["text", null], ["text", []]);
for (let index = 0; index < 200; index += 1) {
  const value = body(false);
  patch.push([value.rollup !== undefined && random(2) ? "rollup" : pick(PROPERTY_TYPES), value]);
}

const storedOptions = [
  { id: "o1", name: "甲" },
  { name: "乙", id: "o2", group: "doing", color: "x" },
  { id: "o3", name: "丙", group: "done" },
  { id: "o1", name: "重复" },
  { id: "bad id", name: "x" },
  { id: "o4", name: "" },
  { id: "o5", name: "a".repeat(81) },
  { id: 6, name: "x" },
  { id: "o7", name: "x", group: null },
  null,
];
const storedRelations = [
  { targetDatabaseId: "d1", twoWay: true, reversePropertyId: "p9" },
  { reversePropertyId: null, twoWay: false, targetDatabaseId: "d1", x: 1 },
  { targetDatabaseId: "d1", twoWay: false },
  { targetDatabaseId: "d1", twoWay: false, reversePropertyId: "bad id" },
  { targetDatabaseId: "bad id", twoWay: false, reversePropertyId: null },
  null,
];
const read = [];
const addRead = (type, text) => {
  let stored = null;
  try {
    stored = JSON.parse(text);
  } catch {
    stored = null;
  }
  const config = readPropertyConfig(type, stored);
  const property = { id: "p0", name: "列", type, ...config };
  read.push({ type, stored: text, config: propertyConfigJson(config), property: JSON.stringify(property) });
};
for (const type of PROPERTY_TYPES) {
  addRead(type, "{");
  addRead(type, JSON.stringify({ options: [storedOptions[0]], relation: storedRelations[0], rollup: rollups[0], formula: formulas[0] }));
}
for (const option of storedOptions) {
  for (const type of ["select", "status"]) {
    addRead(type, JSON.stringify({ options: [option] }));
    addRead(type, JSON.stringify({ options: [storedOptions[type === "status" ? 2 : 0], option] }));
  }
}
for (const relation of storedRelations) addRead("relation", JSON.stringify({ relation }));
for (const rollup of rollups) addRead("rollup", JSON.stringify({ rollup }));
for (const formula of formulas) addRead("formula", JSON.stringify({ formula }));
addRead("select", "[]");
addRead("select", '{"options":{}}');

const operators = Object.fromEntries(
  PROPERTY_TYPES.map((type) => [type, { writable: propertyRule(type).writable, operators: Object.entries(propertyRule(type).operators) }]),
);

writeCases("properties", {
  rules: JSON.stringify(operators),
  rollupFns: ROLLUP_FNS.join(","),
  create: create.map((value) => {
    const input = JSON.stringify(value);
    return { input, ...outcome(() => parsePropertyCreate(JSON.parse(input))) };
  }),
  patch: patch.map(([type, value]) => {
    const input = JSON.stringify(value);
    return { type, input, ...outcome(() => parsePropertyPatch(type, JSON.parse(input))) };
  }),
  read,
});

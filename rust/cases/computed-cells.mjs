// 用 TypeScript 实现生成整表计算的对照数据 core/src/domain/computed_cells_cases.json。用法：node rust/cases/computed-cells.mjs
import { loadSource } from "../../scripts/repo.mjs";
import { seeded, writeCases } from "./table-cases.mjs";

const { formulaHasCycle, projectComputedCells } = await loadSource("packages/domain/src/computed-cells.ts");
const { readPropertyConfig } = await loadSource("packages/domain/src/properties.ts");
const { cellFromJson } = await loadSource("packages/domain/src/cells.ts");

const { random, pick } = seeded(20270101);
const chance = (percent) => random(100) < percent;
const now = Date.UTC(2026, 11, 31, 16, 30);

// 一列写成 [编号, 类型, 设置]；一行写成 [编号, 单元格]，单元格是存下的 JSON 文字。
const options = [{ id: "o1", name: "甲" }, { id: "o2", name: "😀" }, { id: "o3", name: "2026-05-01" }];
const optionConfig = (type) => ({ options: type === "status" ? options.map((item) => ({ ...item, group: "todo" })) : options });
const formula = (id, source) => [id, "formula", { formula: { source } }];
const rollup = (id, relation, target, fn) => [id, "rollup", { rollup: { relationPropertyId: relation, targetPropertyId: target, fn } }];
const relation = (id, target) => [id, "relation", { relation: { targetDatabaseId: target, twoWay: false, reversePropertyId: null } }];

function run(databases, live, hops = []) {
  const stamp = (id, month) => `2026-${month}-0${(id.length % 9) + 1}T00:00:00.000Z`;
  const input = databases.map(([id, properties, rows]) => {
    const built = properties.map(([propertyId, type, config]) => ({ id: propertyId, name: propertyId, type, ...readPropertyConfig(type, config) }));
    return {
      id,
      properties: built,
      rows: rows.map(([rowId, cells]) => {
        const read = Object.entries(cells).flatMap(([propertyId, json]) => {
          const cell = cellFromJson(built.find((item) => item.id === propertyId).type, json);
          if (cell?.kind === "file") cell.name = cell.fileId === "f0" ? null : cell.fileId === "f1" ? "" : `${cell.fileId}.pdf`;
          return cell ? [[propertyId, cell]] : [];
        });
        return { id: rowId, title: rowId, databaseId: id, createdAt: stamp(rowId, "01"), updatedAt: stamp(rowId, "02"), cells: new Map(read) };
      }),
    };
  });
  const pages = new Map(Object.entries(live).map(([id, [title, databaseId]]) => [id, { title, databaseId }]));
  const result = projectComputedCells(input, pages, now, new Set(hops));
  const ok = Object.fromEntries(Array.from(result, ([row, cells]) => [row, Object.fromEntries(cells)]));
  return { databases, live, hops, ok: JSON.stringify(ok) };
}

// ---- 手写场景 ----

const chain = (length, reversed) => {
  const list = Array.from({ length }, (_, index) => formula(`c${index}`, index === length - 1 ? "1" : `prop("c${index + 1}") + 1`));
  return reversed ? list.reverse() : list;
};
const oneRow = (properties, cells = {}) => [["da", properties, [["r1", cells]]]];

const handmade = [
  run(oneRow(chain(9, false)), {}),
  run(oneRow(chain(10, false)), {}),
  run(oneRow(chain(12, true)), {}),
  run(oneRow([formula("a", 'prop("a")'), formula("b", 'prop("c")'), formula("c", 'prop("b")'), formula("d", 'prop("b")'), formula("e", "1")]), {}),
  run(oneRow([formula("a", "1"), formula("b", 'prop("a")')]), {}, ["a", "gone"]),
  // 名字算出来的引用不进依赖表，先后次序决定读不读得到。
  run(oneRow([formula("a", 'prop(concat("c"))'), formula("b", 'prop(concat("c", "")) + 1'), formula("c", "2"), formula("d", 'prop(concat("c"))'), formula("e", 'prop(concat("e"))')]), {}),
  run(oneRow([formula("a", "("), formula("b", 'prop("a") + 1'), ["c", "formula", {}], formula("d", 'prop("c")'), ["e", "rollup", {}], formula("f", 'prop("nope")'), formula("g", `${"9".repeat(300)} * ${"9".repeat(300)}`), formula("h", 'prop("g") - prop("g")'), formula("i", 'concat(prop("g"), prop("h"))'), formula("j", 'prop("h") >= 1')]), {}),
];

const values = [["ok", '"x"'], ["", '""'], ["n", "3"], ["big", "1e15"], ["d1", '"2026-01-31"'], ["d2", '"2025-12-01"']];
const kinds = { num: "number", txt: "text", chk: "checkbox", day: "date", made: "created_time", edited: "edited_time", sel: "select", multi: "multi_select", file: "file" };
const target = Object.entries(kinds).map(([id, type]) => [id, type, type === "select" || type === "multi_select" ? optionConfig(type) : {}]);
const targetRows = [
  ["t1", { num: "3", txt: '"x"', chk: "true", day: '"2026-03-01"', sel: '"o1"', multi: '["o2","o1","gone"]', file: '{"fileId":"f2"}' }],
  ["t2", { num: "-1.5", txt: '""', chk: "false", day: '"2025-03-01"', sel: '"gone"', multi: "[]", file: '{"fileId":"f1"}' }],
  ["t3", { num: "0.1", day: '"2026-03-01"', file: '{"fileId":"f0"}' }],
  ["t4", {}],
];
const fns = ["count", "sum", "average", "min", "max", "percent"];
const over = [...Object.keys(kinds), "boom", "text", "nan", "nope"];
const extra = [formula("boom", 'if(empty(prop("num")), 1 / 0, prop("num"))'), formula("text", 'concat(prop("txt"), prop("sel"))'), formula("nan", `${"9".repeat(300)} * ${"9".repeat(300)} * 0`)];
for (const links of [["t1", "t3"], ["t1", "t2", "t3"], ["t4"], ["t1", "dead", "wrong", "t1"], []]) {
  const properties = [relation("rel", "db"), ...over.flatMap((name) => fns.map((fn) => rollup(`${fn}_${name}`, "rel", fn === "count" ? null : name, fn)))];
  handmade.push(run([["da", properties, [["r1", { rel: JSON.stringify(links) }]]], ["db", [...target, ...extra], targetRows]], { t1: ["一", "db"], t2: ["", "db"], t3: ["三", "db"], t4: ["四", "db"], wrong: ["别处", "da"] }));
}
handmade.push(
  run(
    [
      ["da", [relation("rel", "db"), rollup("sum", "rel", "back", "sum"), rollup("bad", "nope", null, "count"), rollup("notrel", "num", null, "count"), rollup("other", "rel", "num", "sum"), ["num", "number", {}], formula("names", 'prop("rel")'), formula("far", 'prop("inner")'), formula("loop", 'prop("mirror")')], [["r1", { rel: '["s1","s2"]', num: "5" }], ["r2", {}]]],
      ["db", [relation("up", "da"), ["inner", "number", {}], rollup("back", "up", "num", "sum"), rollup("mirror", "up", "loop", "max")], [["s1", { up: '["r1","r2"]', inner: "1" }], ["s2", { up: '["r1"]' }]]],
    ],
    { r1: ["行一", "da"], r2: ["行二", "da"], s1: ["子一", "db"], s2: ["子二", "db"] },
  ),
);

// ---- 随机场景 ----

const leafTypes = ["number", "number", "number", "text", "checkbox", "date", "date", "select", "status", "multi_select", "file", "url", "email", "phone", "created_time", "edited_time"];
const cellText = (type, pages) => {
  if (type === "number") return pick(["0", "1", "7", "-2.5", "0.1", "1e15", "3"]);
  if (type === "checkbox") return pick(["true", "false"]);
  if (type === "date") return pick(['"2026-01-31"', '"2024-02-29"', '"2027-01-01"', '"abc"']);
  if (type === "select" || type === "status") return pick(['"o1"', '"o2"', '"o3"', '"gone"']);
  if (type === "multi_select") return pick(['["o1"]', '["o3","o2"]', "[]"]);
  if (type === "file") return pick(['{"fileId":"f0"}', '{"fileId":"f1"}', '{"fileId":"f2"}']);
  if (type === "relation") return JSON.stringify(Array.from({ length: random(4) }, () => pick(pages)));
  return pick(values.slice(0, 4).map((item) => JSON.stringify(item[0])).concat('"中文 😀"', '"2026-02-03"'));
};
const templates = [
  "X", "X + Y", "X - Y", "X * 2", "X / Y", "-X", "max(X, Y)", "min(X, Y, 3)", "mod(X, Y)", "round(X)", "X == Y", "X != Y", "X > Y", "X <= Y", 'concat(X, "-", Y)',
  "if(empty(X), Y, X)", "length(X)", "upper(X)", 'contains(X, "甲")', 'dateAdd(X, 1, "month")', 'dateBetween(X, now(), "day")', "year(X)", "and(X, Y)", "or(X, Y)", "not(X)", 'prop(concat("a", "1"))', "1 / 0", "now()",
];

const generated = [];
for (let round = 0; round < 45; round += 1) {
  const ids = ["da", "db", "dc"].slice(0, 2 + random(2));
  const schemas = ids.map((database, at) => {
    const letter = "abc"[at];
    const leaves = Array.from({ length: 2 + random(3) }, (_, index) => {
      const type = pick(leafTypes);
      return [`${letter}${index}`, type, type === "select" || type === "multi_select" || type === "status" ? optionConfig(type) : {}];
    });
    const links = Array.from({ length: 1 + random(2) }, (_, index) => relation(`${letter}r${index}`, chance(92) ? pick(ids) : "zz"));
    const computed = Array.from({ length: 2 + random(5) }, (_, index) => `${letter}x${index}`);
    return { database, leaves, links, computed };
  });
  const columnsOf = (schema) => [...schema.leaves.map((item) => item[0]), ...schema.links.map((item) => item[0]), ...schema.computed];
  const databases = schemas.map((schema) => {
    const reference = (index) => {
      if (chance(4)) return pick(["nope", ...columnsOf(pick(schemas))]);
      if (chance(35)) return chance(85) && index > 0 ? pick(schema.computed.slice(0, index)) : pick(schema.computed);
      return pick([...schema.leaves.map((item) => item[0]), ...schema.links.map((item) => item[0])]);
    };
    const computed = schema.computed.map((id, index) => {
      if (chance(55)) {
        return formula(id, pick(templates).replace("X", () => `prop("${reference(index)}")`).replace("Y", () => (chance(70) ? `prop("${reference(index)}")` : pick(["1", '"甲"', "true", "0"]))));
      }
      const link = chance(93) ? pick(schema.links) : pick(schema.leaves);
      const far = schemas.find((item) => item.database === link[2].relation?.targetDatabaseId) ?? schema;
      const fn = pick(fns);
      return rollup(id, link[0], fn === "count" ? null : chance(93) ? pick(columnsOf(far)) : "nope", fn);
    });
    const properties = [...schema.leaves, ...schema.links, ...computed];
    for (let index = properties.length - 1; index > 0; index -= 1) {
      const swap = random(index + 1);
      [properties[index], properties[swap]] = [properties[swap], properties[index]];
    }
    return [schema.database, properties, []];
  });
  const rowIds = ids.map((_, at) => Array.from({ length: random(4) }, (_, index) => `${"rst"[at]}${index}`));
  const pages = [...rowIds.flat(), "dead"];
  const live = {};
  databases.forEach(([database, properties, rows], at) => {
    for (const id of rowIds[at]) {
      if (chance(90)) live[id] = [pick(["标题", "", "a😀", id]), chance(95) ? database : pick(ids)];
      const cells = properties.filter(([, type]) => type !== "formula" && type !== "rollup" && !type.endsWith("_time") && chance(80));
      rows.push([id, Object.fromEntries(cells.map(([propertyId, type]) => [propertyId, cellText(type, pages.length > 1 ? pages : ["dead"])]))]);
    }
  });
  const hops = chance(15) ? [pick(schemas[0].computed)] : [];
  generated.push(run(databases, live, hops));
}

// 依赖表判环：[起点, 依赖表, 是否成环]。
const graphs = [];
const line = (length) => Object.fromEntries(Array.from({ length }, (_, index) => [`n${index}`, index < length - 1 ? [`n${index + 1}`] : []]));
for (const deps of [line(9), line(10), { n0: ["n0"] }, { n0: ["n1", "n1"], n1: [] }, { n0: ["gone"] }, {}]) {
  graphs.push(["n0", deps]);
}
for (let round = 0; round < 60; round += 1) {
  const size = 2 + random(12);
  const deps = Object.fromEntries(Array.from({ length: size }, (_, index) => [`n${index}`, Array.from({ length: chance(70) ? 1 : random(3) }, () => `n${chance(85) ? Math.min(size - 1, index + 1) : random(size)}`)]));
  graphs.push([`n${chance(80) ? 0 : random(size)}`, deps]);
}

writeCases("computed_cells", {
  now,
  tables: [...handmade, ...generated],
  graphs: graphs.map(([start, deps]) => [start, deps, formulaHasCycle(start, new Map(Object.entries(deps)))]),
});

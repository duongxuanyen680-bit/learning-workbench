// 生成 core/src/domain/database_rows_cases.json。用法：node rust/cases/table-rows.mjs
import { loadSource } from "../../scripts/repo.mjs";
import { seeded, writeCases } from "./table-cases.mjs";

const { PROPERTY_TYPES, propertyRule } = await loadSource("packages/domain/src/properties.ts");
const { orderRows, toPublicRow } = await loadSource("packages/domain/src/database-rows.ts");
const { parseViewConfig } = await loadSource("packages/domain/src/views.ts");
const { random, pick } = seeded(71);

const options = [{ id: "o1", name: "b" }, { id: "o2", name: "\u{e000}" }, { id: "o3", name: "😀" }];
const properties = PROPERTY_TYPES.map((type) => ({
  id: `p_${type}`,
  name: type,
  type,
  options: ["select", "multi_select", "status"].includes(type) ? options : [],
}));

const words = ["", "a", "ab", "B", "中", "\u{e000}", "😀"];
const days = ["2026-07-28", "2026-07-29", "2026-07-30"];
const numbers = [-1, -0, 0, 2.5, 10];
const times = [Date.UTC(2026, 6, 28, 23, 59), Date.UTC(2026, 6, 29), Date.UTC(2026, 6, 29, 20), Date.UTC(2026, 6, 30)];
const optionId = () => pick(["o1", "o2", "o3", "gone"]);
const some = (make) => Array.from({ length: random(3) }, make);
const cells = {
  text: () => ({ kind: "text", text: pick(words) }),
  url: () => ({ kind: "text", text: pick(words) }),
  email: () => ({ kind: "text", text: pick(words) }),
  phone: () => ({ kind: "text", text: pick(words) }),
  number: () => ({ kind: "number", number: pick(numbers) }),
  select: () => ({ kind: "option", optionId: optionId() }),
  status: () => ({ kind: "option", optionId: optionId() }),
  multi_select: () => ({ kind: "options", optionIds: some(optionId) }),
  date: () => ({ kind: "date", date: pick(days) }),
  checkbox: () => ({ kind: "checkbox", checked: random(2) === 0 }),
  file: () => ({ kind: "file", fileId: pick(["f1", "f2"]), name: pick([null, "", "a.png", "z"]) }),
  relation: () => ({ kind: "relation", pageIds: some(() => pick(["r1", "r2"])) }),
};
const links = () => some(() => ({ pageId: "r", title: pick(words) }));
// mixed 时公式列混着几种值和 NaN，排序比较前后不一致。
const computedValue = (type, mixed) => {
  if (type === "relation") return pick([links(), links(), null]);
  if (type === "rollup") return pick([pick(numbers), pick(numbers), null]);
  if (!mixed) return pick([pick(numbers), pick(numbers), null, { error: "type" }]);
  return pick([pick(numbers), pick(words), true, false, null, { error: "cycle" }, { nan: true }, { fileId: "f", name: null }, ["x", "y"], []]);
};

const dataset = (size, mixed) => {
  const rows = Array.from({ length: size }, (_, at) => {
    const createdAtMs = pick(times);
    const updatedAtMs = pick(times);
    return {
      id: `r${(at * 37) % size}`,
      title: `t${at}`,
      sortKey: pick(["a0", "a1", "a2", "Zz", "a10"]),
      createdAt: new Date(createdAtMs).toISOString(),
      updatedAt: new Date(updatedAtMs).toISOString(),
      createdAtMs,
      updatedAtMs,
      cells: Object.fromEntries(Object.entries(cells).filter(() => random(4) !== 0).map(([type, make]) => [`p_${type}`, make()])),
    };
  });
  const computed = Object.fromEntries(
    rows.filter(() => random(6) !== 0).map((row) => [
      row.id,
      Object.fromEntries(["relation", "rollup", "formula"].filter(() => random(6) !== 0).map((type) => [`p_${type}`, computedValue(type, mixed)])),
    ]),
  );
  return { rows, computed };
};
const datasets = [dataset(30, false), dataset(36, true), dataset(9, true)];
const load = ({ rows, computed }) => ({
  rows: rows.map((row) => ({ ...row, cells: new Map(Object.entries(row.cells)) })),
  computed: new Map(
    Object.entries(computed).map(([id, values]) => [
      id,
      new Map(Object.entries(values).map(([key, value]) => [key, value?.nan ? Number.NaN : value])),
    ]),
  ),
});

const leaf = () => {
  const type = pick(PROPERTY_TYPES);
  const rule = Object.entries(propertyRule(type).operators);
  const inherited = propertyRule(type).operators && ["select", "multi_select", "status"].includes(type) && random(10) === 0;
  const [operator, kind] = inherited ? ["toString", "option"] : pick(rule);
  const value = { text: pick(words.filter(Boolean)), number: pick(numbers), option: pick(["o1", "o2", "o3"]), date: pick(days), boolean: random(2) === 0 }[kind];
  return { propertyId: `p_${type}`, operator, ...(kind === "none" ? {} : { value }) };
};
const group = (depth) => ({
  op: pick(["and", "or"]),
  items: Array.from({ length: 1 + random(3) }, () => (depth < 3 && random(3) === 0 ? group(depth + 1) : leaf())),
});
const sortBy = (type, direction) => ({ propertyId: `p_${type}`, direction });
const configs = [
  { filters: [], sorts: [] },
  ...PROPERTY_TYPES.flatMap((type) => ["asc", "desc"].map((direction) => ({ filters: [], sorts: [sortBy(type, direction)] }))),
  ...PROPERTY_TYPES.flatMap((type) =>
    Object.entries(propertyRule(type).operators).map(([operator, kind]) => {
      const value = { text: "a", number: 0, option: "o1", date: "2026-07-29", boolean: true }[kind];
      return { filters: [{ propertyId: `p_${type}`, operator, ...(kind === "none" ? {} : { value }) }], sorts: [] };
    }),
  ),
  ...Array.from({ length: 40 }, () => ({
    filters: random(2) === 0 ? [leaf()] : [],
    sorts: Array.from({ length: 1 + random(3) }, () => sortBy(pick(PROPERTY_TYPES), pick(["asc", "desc"]))),
  })),
  ...Array.from({ length: 40 }, () => ({ filters: [leaf()], sorts: [], filter: group(1) })),
];

const order = [];
datasets.forEach((data, at) => {
  const { rows, computed } = load(data);
  configs.forEach((config, index) => {
    if (at === 2 && index % 3 !== 0) return;
    const parsed = parseViewConfig(config, properties);
    // 有些用例让条件指向的列已经不在。
    const drop = index % 17 === 5 ? (parsed.sorts[0] ?? parsed.filters[0])?.propertyId : undefined;
    const columns = properties.filter((property) => property.id !== drop);
    const ids = orderRows(rows, columns, parsed, computed).map((row) => row.id).join(",");
    order.push({ dataset: at, config: JSON.stringify(config), drop: drop ?? "", ok: ids });
  });
});
const publicRows = datasets.map((data) => {
  const { rows, computed } = load(data);
  return JSON.stringify(rows.slice(0, 12).map((row) => toPublicRow(row, properties, computed.get(row.id))));
});
writeCases("database_rows", { properties, datasets: datasets.map((data) => JSON.stringify(data)), order, publicRows });

// 生成 core/src/domain/csv_cases.json。用法：node rust/cases/table-csv.mjs
import { loadSource } from "../../scripts/repo.mjs";
import { outcome, seeded, writeCases } from "./table-cases.mjs";

const { databaseToCsv, planCsvImport, CSV_EXPORT_NOTE, MAX_IMPORT_TEXT_BYTES } = await loadSource("packages/domain/src/csv.ts");
const { random, pick } = seeded(59);

const options = [{ id: "o1", name: "甲" }, { id: "o2", name: "a; b" }, { id: "o3", name: "=危险" }, { id: "o4", name: "甲" }];
const property = (id, type, name = type) => ({
  id,
  name,
  type,
  options: ["select", "multi_select", "status"].includes(type) ? options : [],
});
const properties = [
  ...["text", "number", "select", "multi_select", "status", "date", "checkbox", "url", "email", "phone", "file", "created_time", "edited_time", "relation", "rollup", "formula"].map(
    (type) => property(`p_${type}`, type),
  ),
  property("d1", "text", "标题"),
  property("d2", "text", "text"),
  property("d3", "number", "text_2"),
  property("d4", "text", "text"),
];

const pieces = ["", "a", "中", ",", "\"", "\n", "\r", "\r\n", "'", "=", "+", "-", "@", "\t", "1", ".", " ", "x,y", "\u{feff}"];
const noise = () => Array.from({ length: random(5) }, () => pick(pieces)).join("");
const cellValue = () =>
  pick([
    null, noise(), noise(), 0, -0, 1.5, -2, 1e21, 1e-7, true, false, "o1", "o2", "o3", "o9", [], ["o1", "o9", "o2"],
    [{ pageId: "r1", title: noise() }, { pageId: "r2", title: "乙" }], { fileId: "f1", name: noise() }, { fileId: "f1", name: null }, { error: "cycle" },
    "-3", "-3a", "'=x", "''+1", "-.5", "-1.", "-", "--1",
  ]);
const exports = Array.from({ length: 40 }, () => {
  const columns = [...new Set(Array.from({ length: random(6) }, () => pick(properties)))];
  const rows = Array.from({ length: random(4) }, () => ({
    title: noise(),
    cells: Object.fromEntries(columns.filter(() => random(8) !== 0).map((column) => [column.id, cellValue()])),
  }));
  return { columns: columns.map((column) => column.id).join(","), rows, ok: databaseToCsv(columns, rows) };
});
exports.push({ columns: properties.map((column) => column.id).join(","), rows: [], ok: databaseToCsv(properties, []) });

const header = "标题,text,number,select,multi_select,status,date,checkbox,url,email,phone";
const good = {
  标题: ["题", "", "'=x", "''-1", "'a", "-5"],
  text: ["x", "", "\u0001", "'=1", "长".repeat(10)],
  number: ["1", "-2.5", ".5", "5.", "-.5", "007", ""],
  select: ["甲", "=危险", "'=危险", ""],
  multi_select: ["甲", "甲; 甲", "; 甲; ", "", "; "],
  status: ["甲", ""],
  date: ["2026-07-29", ""],
  checkbox: ["true", "false", ""],
  url: ["http://a.com", ""],
  email: ["a@b", ""],
  phone: ["+86 123", ""],
};
const bad = ["x y", "TRUE", "1e3", "+1", " 1", "Infinity", "a; b", "无", "2026-02-30", "@", "9".repeat(400), "1000000000000001"];
const quote = (value) => (/[",\r\n]/.test(value) || random(6) === 0 ? `"${value.replaceAll("\"", "\"\"")}"` : value);
const names = header.split(",");
const generated = () => {
  const used = names.filter(() => random(3) !== 0);
  const lines = Array.from({ length: 1 + random(3) }, () => used.map((name) => quote(random(12) === 0 ? pick(bad) : pick(good[name]))).join(","));
  return [used.join(","), ...lines].join(pick(["\n", "\r\n", "\r"])) + pick(["", "\n"]);
};
const wide = (count) => Array.from({ length: count }, (_, at) => `c${at}`).join(",");
const texts = [
  "", "\u{feff}", "\u{feff}标题\n题", "\n", "标题", "标题\n", "标题\n\n", "标题\r\n\r\n题", "a", "标题,标题", "标题,无", "无,无", "text,text", "标题,text,text_2,text_3",
  "标题,标题_2", "text,标题_2\na,b", "file,created_time,edited_time,relation,rollup,formula\na,b,c,d,e,f", "标题\na,b", "标题,text\na", "标题\n\"a", "标题\n\"a\"b",
  "标题\na\"b", "标题\n\"a\n\nb\"\n\"c", "标题\n\"\"", "标题\n\"\"\"\"", "标题\n\"\"a", "标题\n\"a\rb\"x", "标题,text\n\"\",", "text\n\n", `标题\n${"长".repeat(201)}`,
  `标题,number\n${"长".repeat(201)},x`, wide(40), wide(41), `标题\n${"a\n".repeat(1000)}`, `标题\n${"a\n".repeat(1001)}`, `${wide(41)}\n"`, "checkbox\n\n", "number\n-0", "number\n00.50",
  ...Array.from({ length: 200 }, generated),
  ...Array.from({ length: 60 }, () => `标题,text\n${noise()}${noise()},${noise()}`),
];
const plan = texts.map((text) => {
  const result = outcome(() => planCsvImport(text, properties));
  return { text, ...(result.ok && result.ok.length > 2000 ? { ok: `rows:${JSON.parse(result.ok).length}` } : result) };
});
writeCases("csv", { properties, note: CSV_EXPORT_NOTE, maxBytes: MAX_IMPORT_TEXT_BYTES, exports, plan });

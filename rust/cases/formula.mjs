// 用 TypeScript 实现生成公式解析和取值的对照用例，供 Rust 单元测试核对。用法：node rust/cases/formula.mjs
import { writeFileSync } from "node:fs";
import path from "node:path";
import { loadSource, root } from "../../scripts/repo.mjs";

const { compileFormula, displayFormula, formulaPropIds, parseSource } = await loadSource("packages/domain/src/formula-syntax.ts");
const { evalAst } = await loadSource("packages/domain/src/formula.ts");

let seed = 20260101;
const random = (limit) => (seed = (seed * 48271) % 2147483647) % limit;
const pick = (items) => items[random(items.length)];
const write = (name, cases) =>
  writeFileSync(path.join(root, `rust/core/src/domain/${name}.json`), `[\n${cases.map((item) => JSON.stringify(item)).join(",\n")}\n]\n`);

// ---- 解析：[原文, 存储写法或 null, 存储写法换回列名, 原文里直接写出的编号] ----

const names = new Map([["a", "id-a"], ["价格", "id-price"], ['q"uote', "id-q"], ["back\\slash", "id-b"], ["long", "x".repeat(2100)], ["😀", "id-😀"], ["", "id-blank"]]);
const labels = new Map([["id-a", "甲"], ["id-price", 'a"\\b'], ["id-q", "q"], ["id-😀", "表情"]]);

const nest = (depth, inner = "1") => "abs(".repeat(depth) + inner + ")".repeat(depth);
const chain = (terms) => Array(terms).fill("1").join("+");
const sources = [
  "", " ", "1", "1.5", "1.", ".5", "1.2.3", "01", "1e3", "9".repeat(309), "9".repeat(308), "true", "false", "true()", "null", "x", "abs", "abs 1", "abs(1)", "abs()", "abs(1,2)",
  "abs(1,)", "abs(,1)", "nope(1)", "Abs(1)", "constructor(1)", "toString()", "__proto__(1)", "_a1(1)", "now()", "now( )", "min(1)", "min(1,2)", `min(${chain(1)}${",1".repeat(63)})`,
  `concat(1${",1".repeat(64)})`, "if(true,1,2)", "if(true,1)", "-1", "--1", "!true", "!!true", "-!1", "1-", "1 2", "(1)", "((1", "1)", "()", "1+2*3-4/5", "(1+2)*3", "1<2<3", "1==2!=3",
  "true&&false||!true&&1>=2", "1 = 1", "1 & 2", "1 | 2", "1 % 2", "a.b", "\t1\r\n+ 2", "1\u00a0+2", "1+\u30002", "１", '""', '"', '"abc', '"a\\n"', '"a\\\\b\\"c"', '"a\\', '"a\nb"', '"a\rb"', '"a\tb"', '"中文 😀"',
  `"${"😀".repeat(500)}"`, `"${"字".repeat(501)}"`, nest(8), nest(9), nest(8, "(((1)))"), "((((((((((((1))))))))))))", `${"(".repeat(400)}1${")".repeat(400)}`, `${"(".repeat(499)}1${")".repeat(499)}`,
  chain(32), chain(33), `${"-".repeat(63)}1`, `${"-".repeat(64)}1`, `${" ".repeat(999)}1`, `${" ".repeat(1000)}1`, `concat("${"😀".repeat(480)}", "${"😀".repeat(480)}")`,
  'prop("a")', 'prop("价格") * 2', "prop(a)", "prop(1)", 'prop("a","a")', 'prop(("a"))', 'prop(concat("a"))', 'prop ( "a" ) + prop("a")', 'prop("missing")', 'prop("q\\"uote")', 'prop("back\\\\slash")',
  'prop("long")', 'prop("long")+prop("long")', 'concat("prop(\\"a\\")", prop("价格"))', 'if(prop("a")>1, prop("价格"), prop("😀"))', 'prop("id-a")', 'prop("id-price") + prop("id-nope")', 'prop("")', "1/0",
];
const atoms = ["1", "2.5", '"a"', '"', "true", "(", ")", ",", "+", "-", "*", "/", "!", "=", "==", "!=", "<", "<=", "&&", "||", "abs", "if", "prop", '"a"', '"价格"', " ", ".", "\\"];
for (let round = 0; round < 500; round += 1) {
  sources.push(Array.from({ length: 1 + random(9) }, () => pick(atoms)).join(""));
}

const refused = (run, fallback) => {
  try {
    return run();
  } catch (error) {
    if (error.name !== "ValidationError") throw error;
    return fallback;
  }
};
// 开头一行是两张对照表。
write("formula_syntax_cases", [
  [Object.fromEntries(names), Object.fromEntries(labels)],
  ...[...new Set(sources)].map((source) => {
    const stored = refused(() => compileFormula(source, (name) => names.get(name) ?? null), null);
    const shown = displayFormula(stored ?? source, (id) => labels.get(id) ?? null);
    return [source, stored, shown, formulaPropIds(source)];
  }),
]);

// ---- 取值：[原文, 结果]。结果写成 种类:内容 ----

const values = {
  zero: { k: "n", v: 0 }, one: { k: "n", v: 1 }, seven: { k: "n", v: 7 }, neg: { k: "n", v: -2.5 }, frac: { k: "n", v: 0.1 }, half: { k: "n", v: -0.4 }, big: { k: "n", v: 1e21 },
  huge: { k: "n", v: 1e308 }, inf: { k: "n", v: Infinity }, ninf: { k: "n", v: -Infinity }, nan: { k: "n", v: NaN }, nil: { k: "z" }, blank: { k: "s", v: "" },
  text: { k: "s", v: "Ab c" }, emoji: { k: "s", v: "a😀中文👨‍👩‍👧b" }, greek: { k: "s", v: "ΟΔΟΣ ß İ ǅ ﬁ" }, high: { k: "s", v: "\ue000" }, astral: { k: "s", v: "😀" },
  day: { k: "d", v: "2026-01-31" }, leap: { k: "d", v: "2024-02-29" }, later: { k: "d", v: "2027-03-01" }, old: { k: "d", v: "0100-01-01" }, last: { k: "d", v: "9999-12-31" },
  junk: { k: "d", v: "abc" }, stamp: { k: "s", v: "2026-03-05T10:00:00.000Z" }, nodate: { k: "s", v: "2026-02-30" }, yes: { k: "b", v: true }, no: { k: "b", v: false },
  cycle: { k: "e", code: "cycle" }, syntax: { k: "e", code: "syntax" },
};
const now = Date.UTC(2026, 11, 31, 16, 30);
const encode = (value) => (value.k === "z" ? "z" : value.k === "e" ? `e:${value.code}` : `${value.k}:${value.v}`);
const evaluate = (source) =>
  encode(evalAst(parseSource(source, 4096), { nowMs: now, prop: (id) => values[id] ?? { k: "e", code: "missing" } }));

const cases = new Map();
const record = (source) => {
  const result = refused(() => evaluate(source), "!");
  if (result !== "!") cases.set(source, result);
};
const ref = (name) => `prop("${name}")`;
// 随机组合里类型错误太多，只留一部分。
const sample = (source) => {
  if (refused(() => evaluate(source), "!") !== "e:type" || random(5) === 0) record(source);
};
const numbers = [...["zero", "one", "seven", "neg", "frac", "half", "big", "huge", "inf", "ninf", "nan", "nil"].map(ref), "2.5", "3"];
const texts = [...["blank", "text", "emoji", "greek", "high", "astral", "stamp", "nil"].map(ref), '"a"', '""', '"中文"'];
const flags = [ref("yes"), ref("no"), ref("nil"), "true", "false", ref("cycle"), "1"];
const pool = [...Object.keys(values).map(ref), ref("gone"), "1", "0", "2.5", '"a"', '""', '"day"', "true"];
const dates = ["day", "leap", "later", "old", "last", "stamp", "nil"].map(ref);
const units = ['"day"', '"month"', '"year"', '"week"', ref("nil"), "1", ref("cycle")];
const amounts = ["0", "1", "-1", "13", "-25", "400", "-2026", "3000000", "-3000000", "99999999999", "1.5", "-0.5", "2.75", ref("inf"), ref("ninf"), ref("nan"), ref("big"), ref("nil"), '"1"'];

// 一个参数的函数试全部取值。
for (const name of ["abs", "round", "not", "empty", "concat", "length", "lower", "upper", "formatDate", "year", "month", "day", "prop"]) {
  for (const value of pool) record(`${name}(${value})`);
}
for (const value of pool) {
  record(`-${value}`);
  record(`!${value}`);
}
for (const value of numbers) {
  record(`${value} / 0`);
  record(`mod(${value}, -0)`);
}
for (const round of ["0.5", "-0.5", "-1.5", "2.4999999999999996", "0.49999999999999994", "4503599627370497"]) record(`round(${round})`);
record("now()");
record('concat(now(), " ", year(now()), month(now()), day(now()))');
const byType = [numbers, texts, flags, [...["day", "leap", "later", "old", "last", "junk", "nil"].map(ref), "now()"]];
const pair = () => {
  const kind = pick(byType);
  return random(4) === 0 ? [pick(pool), pick(pool)] : [pick(kind), pick(kind)];
};
for (const op of ["+", "-", "*", "/", "==", "!=", ">", ">=", "<", "<=", "&&", "||"]) {
  for (let round = 0; round < 60; round += 1) sample(pair().join(` ${op} `));
  for (const name of ["nan", "inf", "zero", "nil", "cycle", "day", "astral"]) {
    record(`${ref(name)} ${op} ${ref(name)}`);
  }
  record(`${ref("high")} ${op} ${ref("astral")}`);
  record(`${ref("zero")} ${op} -0`);
}
for (const [name, args] of [["min", numbers], ["max", numbers], ["mod", numbers], ["contains", texts], ["and", flags], ["or", flags], ["concat", pool]]) {
  for (let round = 0; round < 60; round += 1) sample(`${name}(${pick(args)}, ${pick(random(5) ? args : pool)})`);
  if (name !== "mod" && name !== "contains") {
    for (let round = 0; round < 30; round += 1) sample(`${name}(${pick(args)}, ${pick(args)}, ${pick(random(5) ? args : pool)})`);
  }
}
for (const name of ["if", "slice", "replace", "dateAdd", "dateBetween"]) {
  for (let round = 0; round < 70; round += 1) sample(`${name}(${pick(pool)}, ${pick(pool)}, ${pick(pool)})`);
}
const strings = [ref("emoji"), ref("text"), ref("blank"), ref("nil"), '"aaa"', ref("greek")];
for (let round = 0; round < 120; round += 1) {
  const bound = () => pick(["0", "1", "2", "3", "5", "100", "1.9", "-1", "-0", ref("inf"), ref("nan"), ref("big")]);
  record(`slice(${pick(strings)}, ${bound()}, ${bound()})`);
  record(`replace(${pick(strings)}, ${pick(['"a"', '"😀"', '""', '" "', '"中文"', ref("nil")])}, ${pick(['"$&"', '"x"', '""', ref("nil"), "1"])})`);
  record(`contains(${pick(strings)}, ${pick(['"a"', '"😀"', '""', '"中文"', ref("nil")])})`);
}
for (const name of ["day", "leap", "old", "last"]) {
  for (const amount of amounts) {
    for (const unit of ['"day"', '"month"', '"year"']) record(`dateAdd(${ref(name)}, ${amount}, ${unit})`);
  }
}
for (const source of [
  'dateAdd(prop("day"), -1926, "year")', 'dateAdd(prop("leap"), -2024, "year")', 'dateAdd(prop("day"), -24311, "month")', 'dateAdd(prop("day"), 273734, "year")', 'dateAdd(prop("day"), 273733, "year")',
  'dateAdd(prop("day"), -273847, "year")', 'dateAdd(prop("day"), 99979000, "day")', 'dateAdd(prop("day"), -100020000, "day")', 'dateAdd(prop("day"), -800000, "day")', 'dateAdd(prop("day"), 3000000, "day")',
  'year(dateAdd(prop("last"), 1, "day"))', 'dateAdd(dateAdd(prop("day"), -3000, "year"), 1, "day")', 'dateBetween(dateAdd(prop("day"), 1, "day"), prop("leap"), "day")',
]) record(source);
for (const from of dates) {
  for (const to of dates) {
    for (const unit of ['"day"', '"month"', '"year"']) record(`dateBetween(${from}, ${to}, ${unit})`);
  }
}
for (let round = 0; round < 60; round += 1) {
  sample(`dateAdd(${pick(dates)}, ${pick(amounts)}, ${pick(units)})`);
  sample(`dateBetween(${pick(dates)}, ${pick(pool)}, ${pick(units)})`);
}
// 随机拼出的嵌套表达式。
const calls = { abs: 1, round: 1, not: 1, empty: 1, length: 1, upper: 1, year: 1, min: 2, max: 2, mod: 2, concat: 2, contains: 2, and: 2, or: 2, if: 3, slice: 3, replace: 3, dateAdd: 3, dateBetween: 3 };
const expression = (depth) => {
  if (depth <= 0 || random(4) === 0) return pick(pool);
  const shape = random(4);
  if (shape === 0) return `${expression(depth - 1)} ${pick(["+", "-", "*", "/", "==", "!=", ">", "<=", "&&", "||"])} ${expression(depth - 1)}`;
  if (shape === 1) return `${pick(["-", "!"])}(${expression(depth - 1)})`;
  const name = pick(Object.keys(calls));
  return `${name}(${Array.from({ length: calls[name] }, () => expression(depth - 1)).join(", ")})`;
};
for (let round = 0; round < 900; round += 1) sample(expression(3));

// 开头几行是公式里能读到的值。
write("formula_eval_cases", [...Object.entries(values).map(([name, value]) => [`@${name}`, encode(value)]), ...cases]);

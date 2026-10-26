import { ValidationError } from "./index";
import type { DatabaseProperty, PublicCell, PublicOption, RelationLink } from "./databases";

export const MAX_FORMULA_SOURCE = 1000;
export const MAX_FORMULA_NODES = 64;
export const MAX_FORMULA_NESTING = 8;
export const MAX_FORMULA_STRING = 500;
export const MAX_FORMULA_HOPS = 8;
const STORED_FORMULA_LIMIT = 4096;

const FORMULA_ERROR = "Invalid formula";

type Ast =
  | { k: "num"; v: number }
  | { k: "str"; v: string }
  | { k: "bool"; v: boolean }
  | { k: "call"; name: string; args: Ast[] }
  | { k: "unary"; op: "-" | "!"; arg: Ast }
  | { k: "bin"; op: string; left: Ast; right: Ast };

type Value =
  | { k: "n"; v: number }
  | { k: "s"; v: string }
  | { k: "b"; v: boolean }
  | { k: "d"; v: string }
  | { k: "z" }
  | { k: "e"; code: "type" | "divide" | "cycle" | "missing" | "syntax" };

export type FormulaCell =
  | { kind: "text"; text: string }
  | { kind: "number"; number: number }
  | { kind: "option"; optionId: string }
  | { kind: "options"; optionIds: string[] }
  | { kind: "date"; date: string }
  | { kind: "checkbox"; checked: boolean }
  | { kind: "file"; name: string | null }
  | { kind: "relation"; pageIds: string[] };

export type FormulaRow = {
  id: string;
  title: string;
  databaseId: string;
  createdAt: string;
  updatedAt: string;
  cells: ReadonlyMap<string, FormulaCell>;
};

export type FormulaDatabase = {
  id: string;
  properties: readonly DatabaseProperty[];
  rows: readonly FormulaRow[];
};

type LivePage = { title: string; databaseId: string };

type FnSpec = {
  min: number;
  max: number;
  lazy?: boolean;
};

const FUNCTIONS: Record<string, FnSpec> = {
  abs: { min: 1, max: 1 },
  round: { min: 1, max: 1 },
  min: { min: 2, max: 64 },
  max: { min: 2, max: 64 },
  mod: { min: 2, max: 2 },
  if: { min: 3, max: 3, lazy: true },
  and: { min: 2, max: 64, lazy: true },
  or: { min: 2, max: 64, lazy: true },
  not: { min: 1, max: 1 },
  empty: { min: 1, max: 1 },
  concat: { min: 1, max: 64 },
  length: { min: 1, max: 1 },
  slice: { min: 3, max: 3 },
  contains: { min: 2, max: 2 },
  replace: { min: 3, max: 3 },
  lower: { min: 1, max: 1 },
  upper: { min: 1, max: 1 },
  now: { min: 0, max: 0 },
  dateAdd: { min: 3, max: 3 },
  dateBetween: { min: 3, max: 3 },
  formatDate: { min: 1, max: 1 },
  year: { min: 1, max: 1 },
  month: { min: 1, max: 1 },
  day: { min: 1, max: 1 },
  prop: { min: 1, max: 1 },
};

function fail(message: string): never {
  throw new ValidationError(message);
}

function codePoints(value: string): number {
  return Array.from(value).length;
}

type Token =
  | { t: "num"; v: number }
  | { t: "str"; v: string; start: number; end: number }
  | { t: "id"; v: string }
  | { t: "op"; v: string }
  | { t: "lp" }
  | { t: "rp" }
  | { t: "comma" };

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index] ?? "";
    if (char === " " || char === "\n" || char === "\t" || char === "\r") {
      index += 1;
      continue;
    }
    if (char === "(") {
      tokens.push({ t: "lp" });
      index += 1;
      continue;
    }
    if (char === ")") {
      tokens.push({ t: "rp" });
      index += 1;
      continue;
    }
    if (char === ",") {
      tokens.push({ t: "comma" });
      index += 1;
      continue;
    }
    const two = source.slice(index, index + 2);
    if (two === "&&" || two === "||" || two === "==" || two === "!=" || two === ">=" || two === "<=") {
      tokens.push({ t: "op", v: two });
      index += 2;
      continue;
    }
    if (char === ">" || char === "<" || char === "+" || char === "-" || char === "*" || char === "/" || char === "!") {
      tokens.push({ t: "op", v: char });
      index += 1;
      continue;
    }
    if (char === '"') {
      const start = index;
      let value = "";
      index += 1;
      let closed = false;
      while (index < source.length) {
        const next = source[index] ?? "";
        if (next === '"') {
          closed = true;
          index += 1;
          break;
        }
        if (next === "\\") {
          const escaped = source[index + 1];
          if (escaped !== "\\" && escaped !== '"') {
            fail(FORMULA_ERROR);
          }
          value += escaped;
          index += 2;
          continue;
        }
        if (next === "\n" || next === "\r") {
          fail(FORMULA_ERROR);
        }
        value += next;
        index += 1;
      }
      if (!closed || codePoints(value) > MAX_FORMULA_STRING) {
        fail(FORMULA_ERROR);
      }
      tokens.push({ t: "str", v: value, start, end: index });
      continue;
    }
    if (char >= "0" && char <= "9") {
      let end = index + 1;
      while (end < source.length && source[end]! >= "0" && source[end]! <= "9") {
        end += 1;
      }
      if (source[end] === ".") {
        const frac = end + 1;
        if (frac >= source.length || source[frac]! < "0" || source[frac]! > "9") {
          fail(FORMULA_ERROR);
        }
        end = frac + 1;
        while (end < source.length && source[end]! >= "0" && source[end]! <= "9") {
          end += 1;
        }
      }
      const text = source.slice(index, end);
      const value = Number(text);
      if (!Number.isFinite(value)) {
        fail(FORMULA_ERROR);
      }
      tokens.push({ t: "num", v: value });
      index = end;
      continue;
    }
    if ((char >= "A" && char <= "Z") || (char >= "a" && char <= "z") || char === "_") {
      let end = index + 1;
      while (end < source.length) {
        const next = source[end] ?? "";
        const ok =
          (next >= "A" && next <= "Z") || (next >= "a" && next <= "z") || (next >= "0" && next <= "9") || next === "_";
        if (!ok) {
          break;
        }
        end += 1;
      }
      tokens.push({ t: "id", v: source.slice(index, end) });
      index = end;
      continue;
    }
    fail(FORMULA_ERROR);
  }
  return tokens;
}

function parseSource(source: string, maxCodePoints = MAX_FORMULA_SOURCE): Ast {
  if (codePoints(source) < 1 || codePoints(source) > maxCodePoints) {
    fail(FORMULA_ERROR);
  }
  const tokens = tokenize(source);
  let cursor = 0;
  let nodes = 0;
  function node<T extends Ast>(value: T): T {
    nodes += 1;
    if (nodes > MAX_FORMULA_NODES) {
      fail(FORMULA_ERROR);
    }
    return value;
  }
  function peek(): Token | null {
    return tokens[cursor] ?? null;
  }
  function eat(): Token {
    const token = tokens[cursor];
    if (!token) {
      fail(FORMULA_ERROR);
    }
    cursor += 1;
    return token;
  }
  function parseCall(name: string, depth: number): Ast {
    if (depth > MAX_FORMULA_NESTING) {
      fail(FORMULA_ERROR);
    }
    const spec = FUNCTIONS[name];
    if (!spec) {
      fail(FORMULA_ERROR);
    }
    eat();
    const args: Ast[] = [];
    if (peek()?.t !== "rp") {
      args.push(parseOr(depth));
      while (peek()?.t === "comma") {
        eat();
        args.push(parseOr(depth));
      }
    }
    if (eat().t !== "rp" || args.length < spec.min || args.length > spec.max) {
      fail(FORMULA_ERROR);
    }
    return node({ k: "call", name, args });
  }
  function parsePrimary(depth: number): Ast {
    const token = peek();
    if (!token) {
      fail(FORMULA_ERROR);
    }
    if (token.t === "num") {
      eat();
      return node({ k: "num", v: token.v });
    }
    if (token.t === "str") {
      eat();
      return node({ k: "str", v: token.v });
    }
    if (token.t === "id") {
      eat();
      if (token.v === "true" || token.v === "false") {
        if (peek()?.t === "lp") {
          fail(FORMULA_ERROR);
        }
        return node({ k: "bool", v: token.v === "true" });
      }
      if (peek()?.t === "lp") {
        return parseCall(token.v, depth + 1);
      }
      fail(FORMULA_ERROR);
    }
    if (token.t === "lp") {
      eat();
      const inner = parseOr(depth);
      if (eat().t !== "rp") {
        fail(FORMULA_ERROR);
      }
      return inner;
    }
    fail(FORMULA_ERROR);
  }
  function parseUnary(depth: number): Ast {
    const token = peek();
    if (token?.t === "op" && (token.v === "-" || token.v === "!")) {
      eat();
      return node({ k: "unary", op: token.v, arg: parseUnary(depth) });
    }
    return parsePrimary(depth);
  }
  function parseBinary(depth: number, ops: string[], next: (depth: number) => Ast): Ast {
    let left = next(depth);
    for (;;) {
      const token = peek();
      if (token?.t !== "op" || !ops.includes(token.v)) {
        break;
      }
      eat();
      left = node({ k: "bin", op: token.v, left, right: next(depth) });
    }
    return left;
  }
  function parseProduct(depth: number): Ast {
    return parseBinary(depth, ["*", "/"], parseUnary);
  }
  function parseSum(depth: number): Ast {
    return parseBinary(depth, ["+", "-"], parseProduct);
  }
  function parseCompare(depth: number): Ast {
    return parseBinary(depth, ["==", "!=", ">", ">=", "<", "<="], parseSum);
  }
  function parseAnd(depth: number): Ast {
    return parseBinary(depth, ["&&"], parseCompare);
  }
  function parseOr(depth: number): Ast {
    return parseBinary(depth, ["||"], parseAnd);
  }
  const ast = parseOr(0);
  if (cursor !== tokens.length) {
    fail(FORMULA_ERROR);
  }
  return ast;
}

function quoteString(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function rewritePropLiterals(source: string, map: (value: string) => string, maxCodePoints: number): string {
  parseSource(source, maxCodePoints);
  const tokens = tokenize(source);
  const replacements: { start: number; end: number; text: string }[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const name = tokens[index];
    const open = tokens[index + 1];
    const arg = tokens[index + 2];
    const close = tokens[index + 3];
    if (name?.t !== "id" || name.v !== "prop" || open?.t !== "lp" || arg?.t !== "str" || close?.t !== "rp") {
      continue;
    }
    replacements.push({ start: arg.start, end: arg.end, text: quoteString(map(arg.v)) });
  }
  let next = source;
  for (const replacement of replacements.sort((left, right) => right.start - left.start)) {
    next = next.slice(0, replacement.start) + replacement.text + next.slice(replacement.end);
  }
  return next;
}

export function compileFormula(source: string, propertyId: (name: string) => string | null): string {
  const stored = rewritePropLiterals(
    source,
    (name) => {
      const id = propertyId(name);
      if (id === null) {
        fail(FORMULA_ERROR);
      }
      return id;
    },
    MAX_FORMULA_SOURCE,
  );
  if (codePoints(stored) > STORED_FORMULA_LIMIT) {
    fail(FORMULA_ERROR);
  }
  return stored;
}

export function displayFormula(source: string, nameOf: (id: string) => string | null): string {
  try {
    return rewritePropLiterals(source, (id) => nameOf(id) ?? id, STORED_FORMULA_LIMIT);
  } catch (error) {
    if (error instanceof ValidationError) {
      return source;
    }
    throw error;
  }
}

export function formulaPropIds(source: string): string[] {
  const ids: string[] = [];
  let ast: Ast;
  try {
    ast = parseSource(source, STORED_FORMULA_LIMIT);
  } catch (error) {
    if (error instanceof ValidationError) {
      return [];
    }
    throw error;
  }
  function walk(node: Ast) {
    if (node.k === "call") {
      if (node.name === "prop" && node.args[0]?.k === "str") {
        ids.push(node.args[0].v);
      }
      for (const arg of node.args) {
        walk(arg);
      }
      return;
    }
    if (node.k === "unary") {
      walk(node.arg);
    }
    if (node.k === "bin") {
      walk(node.left);
      walk(node.right);
    }
  }
  walk(ast);
  return ids;
}

export function formulaHasCycle(startId: string, deps: ReadonlyMap<string, readonly string[]>, maxHops = MAX_FORMULA_HOPS): boolean {
  const color = new Map<string, "gray" | "black">();
  function walk(id: string, depth: number): boolean {
    if (depth > maxHops) {
      return true;
    }
    const state = color.get(id);
    if (state === "gray") {
      return true;
    }
    if (state === "black") {
      return false;
    }
    color.set(id, "gray");
    for (const next of deps.get(id) ?? []) {
      if (walk(next, depth + 1)) {
        return true;
      }
    }
    color.set(id, "black");
    return false;
  }
  return walk(startId, 0);
}

const NULL_VALUE: Value = { k: "z" };
const TYPE_ERROR: Value = { k: "e", code: "type" };
const DIVIDE_ERROR: Value = { k: "e", code: "divide" };

function isError(value: Value): value is Extract<Value, { k: "e" }> {
  return value.k === "e";
}

function num(value: number): Value {
  return { k: "n", v: value };
}

function text(value: string): Value {
  return { k: "s", v: value };
}

function bool(value: boolean): Value {
  return { k: "b", v: value };
}

function dateValue(value: string): Value {
  return { k: "d", v: value };
}

function asNumber(value: Value): Value | null {
  if (isError(value) || value.k === "z") {
    return value;
  }
  return value.k === "n" ? value : null;
}

function asText(value: Value): Value | null {
  if (isError(value) || value.k === "z") {
    return value;
  }
  return value.k === "s" ? value : null;
}

const DATE_PARTS = /^(\d{4})-(\d{2})-(\d{2})/;
const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;

export function calendarDay(ms: number): string {
  return new Date(ms + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
}

function realDate(value: string): string | null {
  const match = DATE_PARTS.exec(value);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) {
    return null;
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function asDate(value: Value): Value | "bad" | null {
  if (isError(value)) {
    return value;
  }
  if (value.k === "z") {
    return null;
  }
  const raw = value.k === "d" ? value.v : value.k === "s" ? value.v : null;
  if (raw === null) {
    return "bad";
  }
  const date = realDate(raw);
  return date === null ? "bad" : dateValue(date);
}

function padDate(year: number, month: number, day: number): string {
  const sign = year < 0 ? "-" : "";
  const years = String(Math.abs(year)).padStart(4, "0");
  return `${sign}${years}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function shiftDate(iso: string, amount: number, unit: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match || (unit !== "day" && unit !== "month" && unit !== "year")) {
    return null;
  }
  let year = Number(match[1]);
  let month = Number(match[2]);
  let day = Number(match[3]);
  if (unit === "day") {
    const utc = new Date(Date.UTC(year, month - 1, day + amount));
    return padDate(utc.getUTCFullYear(), utc.getUTCMonth() + 1, utc.getUTCDate());
  }
  if (unit === "year") {
    year += amount;
  } else {
    const total = year * 12 + (month - 1) + amount;
    year = Math.floor(total / 12);
    month = (((total % 12) + 12) % 12) + 1;
  }
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  day = Math.min(day, last);
  return padDate(year, month, day);
}

function dateParts(iso: string): { y: number; m: number; d: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) {
    return null;
  }
  return { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) };
}

function dateGap(left: string, right: string, unit: string): number | null {
  if (unit === "day") {
    return Math.round((Date.parse(`${right}T00:00:00Z`) - Date.parse(`${left}T00:00:00Z`)) / 86400000);
  }
  const a = dateParts(left);
  const b = dateParts(right);
  if (!a || !b) {
    return null;
  }
  if (unit === "month") {
    return (b.y - a.y) * 12 + (b.m - a.m);
  }
  if (unit === "year") {
    return b.y - a.y;
  }
  return null;
}

function publish(value: Value): PublicCell | null {
  if (value.k === "z") {
    return null;
  }
  if (value.k === "n") {
    return value.v;
  }
  if (value.k === "s" || value.k === "d") {
    return value.v;
  }
  if (value.k === "b") {
    return value.v;
  }
  return { error: value.code };
}

type EvalCtx = {
  nowMs: number;
  prop: (id: string) => Value;
};

function evalAst(ast: Ast, ctx: EvalCtx): Value {
  if (ast.k === "num") {
    return num(ast.v);
  }
  if (ast.k === "str") {
    return text(ast.v);
  }
  if (ast.k === "bool") {
    return bool(ast.v);
  }
  if (ast.k === "unary") {
    const value = evalAst(ast.arg, ctx);
    if (isError(value)) {
      return value;
    }
    if (ast.op === "!") {
      if (value.k === "z") {
        return NULL_VALUE;
      }
      return value.k === "b" ? bool(!value.v) : TYPE_ERROR;
    }
    if (value.k === "z") {
      return NULL_VALUE;
    }
    return value.k === "n" ? num(-value.v) : TYPE_ERROR;
  }
  if (ast.k === "bin") {
    if (ast.op === "&&" || ast.op === "||") {
      return ast.op === "&&" ? evalAnd([ast.left, ast.right], ctx) : evalOr([ast.left, ast.right], ctx);
    }
    const left = evalAst(ast.left, ctx);
    const right = evalAst(ast.right, ctx);
    if (isError(left)) {
      return left;
    }
    if (isError(right)) {
      return right;
    }
    if (ast.op === "+" || ast.op === "-" || ast.op === "*" || ast.op === "/") {
      if (left.k === "z" || right.k === "z") {
        return NULL_VALUE;
      }
      if (left.k !== "n" || right.k !== "n") {
        return TYPE_ERROR;
      }
      if (ast.op === "/" && right.v === 0) {
        return DIVIDE_ERROR;
      }
      if (ast.op === "+") {
        return num(left.v + right.v);
      }
      if (ast.op === "-") {
        return num(left.v - right.v);
      }
      if (ast.op === "*") {
        return num(left.v * right.v);
      }
      return num(left.v / right.v);
    }
    if (ast.op === "==" || ast.op === "!=") {
      let same: boolean;
      if (left.k === "z" || right.k === "z") {
        same = left.k === "z" && right.k === "z";
      } else if (left.k !== right.k) {
        return TYPE_ERROR;
      } else if (left.k === "n" && right.k === "n") {
        same = left.v === right.v;
      } else if (left.k === "s" && right.k === "s") {
        same = left.v === right.v;
      } else if (left.k === "b" && right.k === "b") {
        same = left.v === right.v;
      } else if (left.k === "d" && right.k === "d") {
        same = left.v === right.v;
      } else {
        return TYPE_ERROR;
      }
      return bool(ast.op === "==" ? same : !same);
    }
    if (left.k === "z" || right.k === "z") {
      return bool(false);
    }
    let compared: number | null = null;
    if (left.k === "n" && right.k === "n") {
      compared = left.v < right.v ? -1 : left.v > right.v ? 1 : 0;
    } else if (left.k === "s" && right.k === "s") {
      compared = left.v < right.v ? -1 : left.v > right.v ? 1 : 0;
    } else if (left.k === "d" && right.k === "d") {
      compared = left.v < right.v ? -1 : left.v > right.v ? 1 : 0;
    }
    if (compared === null) {
      return TYPE_ERROR;
    }
    if (ast.op === ">") {
      return bool(compared > 0);
    }
    if (ast.op === ">=") {
      return bool(compared >= 0);
    }
    if (ast.op === "<") {
      return bool(compared < 0);
    }
    return bool(compared <= 0);
  }
  if (ast.k === "call") {
    return evalCall(ast, ctx);
  }
  return TYPE_ERROR;
}

function evalAnd(args: Ast[], ctx: EvalCtx): Value {
  let seenNull = false;
  for (const arg of args) {
    const value = evalAst(arg, ctx);
    if (isError(value)) {
      return value;
    }
    if (value.k === "b" && value.v === false) {
      return bool(false);
    }
    if (value.k === "z") {
      seenNull = true;
      continue;
    }
    if (value.k !== "b") {
      return TYPE_ERROR;
    }
  }
  return seenNull ? NULL_VALUE : bool(true);
}

function evalOr(args: Ast[], ctx: EvalCtx): Value {
  let seenNull = false;
  for (const arg of args) {
    const value = evalAst(arg, ctx);
    if (isError(value)) {
      return value;
    }
    if (value.k === "b" && value.v === true) {
      return bool(true);
    }
    if (value.k === "z") {
      seenNull = true;
      continue;
    }
    if (value.k !== "b") {
      return TYPE_ERROR;
    }
  }
  return seenNull ? NULL_VALUE : bool(false);
}

function evalCall(ast: Extract<Ast, { k: "call" }>, ctx: EvalCtx): Value {
  if (ast.name === "if") {
    const condition = evalAst(ast.args[0]!, ctx);
    if (isError(condition)) {
      return condition;
    }
    if (condition.k === "z") {
      return evalAst(ast.args[2]!, ctx);
    }
    if (condition.k !== "b") {
      return TYPE_ERROR;
    }
    return evalAst(condition.v ? ast.args[1]! : ast.args[2]!, ctx);
  }
  if (ast.name === "and") {
    return evalAnd(ast.args, ctx);
  }
  if (ast.name === "or") {
    return evalOr(ast.args, ctx);
  }
  const args = ast.args.map((arg) => evalAst(arg, ctx));
  const firstError = args.find(isError);
  if (firstError && ast.name !== "empty" && ast.name !== "concat") {
    return firstError;
  }
  if (ast.name === "prop") {
    const key = args[0]!;
    if (isError(key)) {
      return key;
    }
    if (key.k !== "s") {
      return TYPE_ERROR;
    }
    return ctx.prop(key.v);
  }
  if (ast.name === "now") {
    return dateValue(calendarDay(ctx.nowMs));
  }
  if (ast.name === "abs" || ast.name === "round") {
    const value = asNumber(args[0]!);
    if (value === null) {
      return TYPE_ERROR;
    }
    if (value.k !== "n") {
      return value;
    }
    return num(ast.name === "abs" ? Math.abs(value.v) : Math.round(value.v));
  }
  if (ast.name === "min" || ast.name === "max") {
    const numbers: number[] = [];
    for (const arg of args) {
      const value = asNumber(arg);
      if (value === null) {
        return TYPE_ERROR;
      }
      if (value.k === "z") {
        return NULL_VALUE;
      }
      if (value.k !== "n") {
        return value;
      }
      numbers.push(value.v);
    }
    return num(ast.name === "min" ? Math.min(...numbers) : Math.max(...numbers));
  }
  if (ast.name === "mod") {
    const left = asNumber(args[0]!);
    const right = asNumber(args[1]!);
    if (left === null || right === null) {
      return TYPE_ERROR;
    }
    if (left.k === "z" || right.k === "z") {
      return NULL_VALUE;
    }
    if (left.k !== "n" || right.k !== "n") {
      return left.k === "e" ? left : right;
    }
    if (right.v === 0) {
      return DIVIDE_ERROR;
    }
    return num(left.v % right.v);
  }
  if (ast.name === "not") {
    const value = args[0]!;
    if (isError(value)) {
      return value;
    }
    if (value.k === "z") {
      return NULL_VALUE;
    }
    return value.k === "b" ? bool(!value.v) : TYPE_ERROR;
  }
  if (ast.name === "empty") {
    const value = args[0]!;
    if (isError(value)) {
      return value;
    }
    if (value.k === "z") {
      return bool(true);
    }
    if (value.k === "s") {
      return bool(value.v === "");
    }
    return bool(false);
  }
  if (ast.name === "concat") {
    let out = "";
    for (const arg of args) {
      if (isError(arg)) {
        return arg;
      }
      if (arg.k === "z") {
        continue;
      }
      if (arg.k === "n") {
        out += String(arg.v);
      } else if (arg.k === "b") {
        out += arg.v ? "true" : "false";
      } else if (arg.k === "s" || arg.k === "d") {
        out += arg.v;
      }
    }
    return text(out);
  }
  if (ast.name === "length") {
    const value = asText(args[0]!);
    if (value === null) {
      return TYPE_ERROR;
    }
    if (value.k === "z") {
      return num(0);
    }
    if (value.k !== "s") {
      return value;
    }
    return num(codePoints(value.v));
  }
  if (ast.name === "slice") {
    const value = asText(args[0]!);
    if (value === null) {
      return TYPE_ERROR;
    }
    if (value.k === "z") {
      return NULL_VALUE;
    }
    if (value.k !== "s") {
      return value;
    }
    const start = asNumber(args[1]!);
    const end = asNumber(args[2]!);
    if (start === null || end === null || start.k !== "n" || end.k !== "n" || start.v < 0 || end.v < 0) {
      return TYPE_ERROR;
    }
    const chars = Array.from(value.v);
    const from = Math.min(chars.length, start.v);
    const to = Math.min(chars.length, end.v);
    return text(chars.slice(from, to).join(""));
  }
  if (ast.name === "contains") {
    const value = asText(args[0]!);
    const needle = asText(args[1]!);
    if (value === null || needle === null) {
      return TYPE_ERROR;
    }
    if (value.k === "z" || needle.k === "z") {
      return bool(false);
    }
    if (value.k !== "s" || needle.k !== "s") {
      return value.k === "e" ? value : needle;
    }
    return bool(value.v.includes(needle.v));
  }
  if (ast.name === "replace") {
    const value = asText(args[0]!);
    const find = asText(args[1]!);
    const replacement = asText(args[2]!);
    if (value === null || find === null || replacement === null) {
      return TYPE_ERROR;
    }
    if (value.k === "z") {
      return NULL_VALUE;
    }
    if (value.k !== "s" || find.k !== "s" || replacement.k !== "s") {
      return [value, find, replacement].find((item) => item.k === "e") ?? TYPE_ERROR;
    }
    if (find.v === "") {
      return TYPE_ERROR;
    }
    const at = value.v.indexOf(find.v);
    if (at < 0) {
      return value;
    }
    return text(value.v.slice(0, at) + replacement.v + value.v.slice(at + find.v.length));
  }
  if (ast.name === "lower" || ast.name === "upper") {
    const value = asText(args[0]!);
    if (value === null) {
      return TYPE_ERROR;
    }
    if (value.k === "z") {
      return NULL_VALUE;
    }
    if (value.k !== "s") {
      return value;
    }
    return text(ast.name === "lower" ? value.v.toLowerCase() : value.v.toUpperCase());
  }
  if (ast.name === "formatDate" || ast.name === "year" || ast.name === "month" || ast.name === "day") {
    const value = asDate(args[0]!);
    if (value === "bad") {
      return TYPE_ERROR;
    }
    if (value === null) {
      return NULL_VALUE;
    }
    if (value.k !== "d") {
      return value;
    }
    if (ast.name === "formatDate") {
      return dateValue(value.v);
    }
    const parts = dateParts(value.v);
    if (!parts) {
      return TYPE_ERROR;
    }
    if (ast.name === "year") {
      return num(parts.y);
    }
    if (ast.name === "month") {
      return num(parts.m);
    }
    return num(parts.d);
  }
  if (ast.name === "dateAdd" || ast.name === "dateBetween") {
    const left = asDate(args[0]!);
    const right = ast.name === "dateAdd" ? asNumber(args[1]!) : asDate(args[1]!);
    const unit = asText(args[2]!);
    if (left === "bad" || right === "bad" || unit === null) {
      return TYPE_ERROR;
    }
    if (left === null || right === null || (typeof right !== "string" && right.k === "z")) {
      return NULL_VALUE;
    }
    if (isError(left)) {
      return left;
    }
    if (typeof right !== "string" && isError(right)) {
      return right;
    }
    if (unit.k === "z") {
      return TYPE_ERROR;
    }
    if (unit.k !== "s") {
      return unit;
    }
    if (ast.name === "dateAdd") {
      if (left.k !== "d" || right === null || typeof right === "string" || right.k !== "n") {
        return TYPE_ERROR;
      }
      const next = shiftDate(left.v, right.v, unit.v);
      return next === null ? TYPE_ERROR : dateValue(next);
    }
    if (left.k !== "d" || right === null || typeof right === "string" || right.k !== "d") {
      return TYPE_ERROR;
    }
    const gap = dateGap(left.v, right.v, unit.v);
    return gap === null ? TYPE_ERROR : num(gap);
  }
  return { k: "e", code: "syntax" };
}

function optionName(options: readonly PublicOption[], id: string): string | null {
  return options.find((option) => option.id === id)?.name ?? null;
}

function joinNames(names: readonly string[]): Value {
  return names.length === 0 ? NULL_VALUE : text(names.join("、"));
}

function leafValue(row: FormulaRow, property: DatabaseProperty, live: ReadonlyMap<string, LivePage>): Value {
  if (property.type === "created_time") {
    return text(row.createdAt);
  }
  if (property.type === "edited_time") {
    return text(row.updatedAt);
  }
  if (property.type === "checkbox") {
    const cell = row.cells.get(property.id);
    return bool(cell?.kind === "checkbox" ? cell.checked : false);
  }
  const cell = row.cells.get(property.id);
  if (!cell) {
    return NULL_VALUE;
  }
  if (property.type === "text" || property.type === "url" || property.type === "email" || property.type === "phone") {
    return cell.kind === "text" ? text(cell.text) : NULL_VALUE;
  }
  if (property.type === "number") {
    return cell.kind === "number" ? num(cell.number) : NULL_VALUE;
  }
  if (property.type === "date") {
    return cell.kind === "date" ? dateValue(cell.date) : NULL_VALUE;
  }
  if (property.type === "select" || property.type === "status") {
    if (cell.kind !== "option") {
      return NULL_VALUE;
    }
    const name = optionName(property.options, cell.optionId);
    return name === null ? NULL_VALUE : text(name);
  }
  if (property.type === "multi_select") {
    if (cell.kind !== "options") {
      return NULL_VALUE;
    }
    const names = cell.optionIds.map((id) => optionName(property.options, id)).filter((name): name is string => name !== null);
    return joinNames(names);
  }
  if (property.type === "file") {
    return cell.kind === "file" && cell.name !== null && cell.name !== "" ? text(cell.name) : NULL_VALUE;
  }
  if (property.type === "relation") {
    if (cell.kind !== "relation" || !property.relation) {
      return NULL_VALUE;
    }
    const titles: string[] = [];
    for (const pageId of cell.pageIds) {
      const hit = live.get(pageId);
      if (hit && hit.databaseId === property.relation.targetDatabaseId) {
        titles.push(hit.title);
      }
    }
    return joinNames(titles);
  }
  return NULL_VALUE;
}

function relationLinks(row: FormulaRow, property: DatabaseProperty, live: ReadonlyMap<string, LivePage>): RelationLink[] {
  const cell = row.cells.get(property.id);
  if (cell?.kind !== "relation" || !property.relation) {
    return [];
  }
  const links: RelationLink[] = [];
  for (const pageId of cell.pageIds) {
    const hit = live.get(pageId);
    if (hit && hit.databaseId === property.relation.targetDatabaseId) {
      links.push({ pageId, title: hit.title });
    }
  }
  return links;
}

function dependencyIds(property: DatabaseProperty, byId: ReadonlyMap<string, DatabaseProperty>): string[] {
  if (property.type === "formula" && property.formula) {
    return formulaPropIds(property.formula.source).filter((id) => {
      const target = byId.get(id);
      return target?.type === "formula" || target?.type === "rollup";
    });
  }
  if (property.type === "rollup" && property.rollup?.targetPropertyId) {
    const target = byId.get(property.rollup.targetPropertyId);
    if (target?.type === "formula" || target?.type === "rollup") {
      return [target.id];
    }
  }
  return [];
}

function cycleSet(properties: readonly DatabaseProperty[], byId: ReadonlyMap<string, DatabaseProperty>): Set<string> {
  const deps = new Map<string, string[]>();
  for (const property of properties) {
    if (property.type === "formula" || property.type === "rollup") {
      deps.set(property.id, dependencyIds(property, byId));
    }
  }
  const cycles = new Set<string>();
  const color = new Map<string, "gray" | "black">();
  const stack: string[] = [];
  function walk(id: string) {
    color.set(id, "gray");
    stack.push(id);
    if (stack.length - 1 > MAX_FORMULA_HOPS) {
      cycles.add(id);
    }
    for (const next of deps.get(id) ?? []) {
      if (!deps.has(next)) {
        continue;
      }
      const state = color.get(next);
      if (state === "gray") {
        const from = stack.indexOf(next);
        for (const node of stack.slice(from)) {
          cycles.add(node);
        }
      } else if (state !== "black") {
        walk(next);
      }
    }
    stack.pop();
    color.set(id, "black");
  }
  for (const id of deps.keys()) {
    if (!color.has(id)) {
      walk(id);
    }
  }
  return cycles;
}

function topoOrder(properties: readonly DatabaseProperty[], byId: ReadonlyMap<string, DatabaseProperty>, cycles: ReadonlySet<string>): string[] {
  const deps = new Map<string, string[]>();
  for (const property of properties) {
    if ((property.type === "formula" || property.type === "rollup") && !cycles.has(property.id)) {
      deps.set(
        property.id,
        dependencyIds(property, byId).filter((id) => !cycles.has(id)),
      );
    }
  }
  const ordered: string[] = [];
  const seen = new Set<string>();
  function visit(id: string) {
    if (seen.has(id)) {
      return;
    }
    seen.add(id);
    for (const next of deps.get(id) ?? []) {
      if (deps.has(next)) {
        visit(next);
      }
    }
    ordered.push(id);
  }
  for (const id of deps.keys()) {
    visit(id);
  }
  return ordered;
}

function emptyOf(value: Value): boolean {
  return value.k === "z" || (value.k === "s" && value.v === "");
}

function rollupOf(
  property: DatabaseProperty,
  row: FormulaRow,
  byId: ReadonlyMap<string, DatabaseProperty>,
  rows: ReadonlyMap<string, FormulaRow>,
  read: (row: FormulaRow, property: DatabaseProperty) => Value,
): Value {
  const rollup = property.rollup;
  if (!rollup) {
    return { k: "e", code: "missing" };
  }
  const relation = byId.get(rollup.relationPropertyId);
  const relationCell = row.cells.get(rollup.relationPropertyId);
  if (!relation || relation.type !== "relation" || !relation.relation) {
    return { k: "e", code: "missing" };
  }
  if (relationCell && relationCell.kind !== "relation") {
    return { k: "e", code: "missing" };
  }
  const targetDb = relation.relation.targetDatabaseId;
  const pageIds = relationCell?.kind === "relation" ? relationCell.pageIds : [];
  const linked = pageIds.map((id) => rows.get(id)).filter((item): item is FormulaRow => item !== undefined && item.databaseId === targetDb);
  if (rollup.fn === "count") {
    return num(linked.length);
  }
  const target = rollup.targetPropertyId ? byId.get(rollup.targetPropertyId) : undefined;
  if (!target) {
    return { k: "e", code: "missing" };
  }
  const values = linked.map((item) => read(item, target));
  const error = values.find(isError);
  if (error) {
    return error;
  }
  if (rollup.fn === "percent") {
    if (linked.length === 0) {
      return NULL_VALUE;
    }
    const hits =
      target.type === "checkbox"
        ? values.filter((value) => value.k === "b" && value.v).length
        : values.filter((value) => !emptyOf(value)).length;
    return num(Math.round((hits / linked.length) * 100));
  }
  if (rollup.fn === "sum" || rollup.fn === "average") {
    const numbers: number[] = [];
    for (const value of values) {
      if (value.k === "z") {
        continue;
      }
      if (value.k !== "n") {
        return TYPE_ERROR;
      }
      numbers.push(value.v);
    }
    if (rollup.fn === "sum") {
      return num(numbers.reduce((total, value) => total + value, 0));
    }
    return numbers.length === 0 ? NULL_VALUE : num(numbers.reduce((total, value) => total + value, 0) / numbers.length);
  }
  const present = values.filter((value) => value.k !== "z");
  if (present.length === 0) {
    return NULL_VALUE;
  }
  const kind = present[0]?.k;
  if (kind !== "n" && kind !== "d") {
    return TYPE_ERROR;
  }
  for (const value of present) {
    if (value.k !== kind) {
      return TYPE_ERROR;
    }
  }
  const sorted = present.slice().sort((left, right) => {
    const a = left.k === "n" ? left.v : left.k === "d" ? left.v : "";
    const b = right.k === "n" ? right.v : right.k === "d" ? right.v : "";
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const picked = rollup.fn === "min" ? sorted[0] : sorted[sorted.length - 1];
  return picked ?? NULL_VALUE;
}

export function projectComputedCells(
  databases: readonly FormulaDatabase[],
  live: ReadonlyMap<string, LivePage>,
  nowMs: number,
  hopCycles?: ReadonlySet<string>,
): Map<string, Map<string, PublicCell | null>> {
  const byId = new Map<string, DatabaseProperty>();
  const ownerOf = new Map<string, string>();
  const rows = new Map<string, FormulaRow>();
  const properties: DatabaseProperty[] = [];
  for (const database of databases) {
    for (const property of database.properties) {
      byId.set(property.id, property);
      ownerOf.set(property.id, database.id);
      properties.push(property);
    }
    for (const row of database.rows) {
      rows.set(row.id, row);
    }
  }
  const cycles = cycleSet(properties, byId);
  for (const id of hopCycles ?? []) {
    cycles.add(id);
  }
  const order = topoOrder(properties, byId, cycles);
  const cache = new Map<string, Map<string, Value>>();
  function slot(rowId: string): Map<string, Value> {
    const found = cache.get(rowId);
    if (found) {
      return found;
    }
    const created = new Map<string, Value>();
    cache.set(rowId, created);
    return created;
  }
  function read(row: FormulaRow, property: DatabaseProperty): Value {
    if (property.type === "formula" || property.type === "rollup") {
      if (cycles.has(property.id)) {
        return { k: "e", code: "cycle" };
      }
      return slot(row.id).get(property.id) ?? { k: "e", code: "missing" };
    }
    return leafValue(row, property, live);
  }
  for (const property of properties) {
    if (!cycles.has(property.id) || (property.type !== "formula" && property.type !== "rollup")) {
      continue;
    }
    const database = databases.find((item) => item.properties.some((candidate) => candidate.id === property.id));
    for (const row of database?.rows ?? []) {
      slot(row.id).set(property.id, { k: "e", code: "cycle" });
    }
  }
  for (const propertyId of order) {
    const property = byId.get(propertyId);
    if (!property) {
      continue;
    }
    const database = databases.find((item) => item.id === rowsOf(property, databases));
    const databaseRows = database?.rows ?? [];
    for (const row of databaseRows) {
      slot(row.id).set(propertyId, evaluateProperty(property, row, byId, ownerOf, rows, nowMs, read));
    }
  }
  const projected = new Map<string, Map<string, PublicCell | null>>();
  for (const database of databases) {
    for (const row of database.rows) {
      const cells = new Map<string, PublicCell | null>();
      for (const property of database.properties) {
        if (property.type === "relation") {
          cells.set(property.id, relationLinks(row, property, live));
        } else if (property.type === "formula" || property.type === "rollup") {
          cells.set(property.id, publish(read(row, property)));
        }
      }
      projected.set(row.id, cells);
    }
  }
  return projected;
}

function rowsOf(property: DatabaseProperty, databases: readonly FormulaDatabase[]): string {
  return databases.find((database) => database.properties.some((item) => item.id === property.id))?.id ?? "";
}

function evaluateProperty(
  property: DatabaseProperty,
  row: FormulaRow,
  byId: ReadonlyMap<string, DatabaseProperty>,
  ownerOf: ReadonlyMap<string, string>,
  rows: ReadonlyMap<string, FormulaRow>,
  nowMs: number,
  read: (row: FormulaRow, property: DatabaseProperty) => Value,
): Value {
  if (property.type === "rollup") {
    return rollupOf(property, row, byId, rows, read);
  }
  if (property.type !== "formula" || !property.formula) {
    return { k: "e", code: "missing" };
  }
  let ast: Ast;
  try {
    ast = parseSource(property.formula.source, STORED_FORMULA_LIMIT);
  } catch (error) {
    if (error instanceof ValidationError) {
      return { k: "e", code: "syntax" };
    }
    throw error;
  }
  return evalAst(ast, {
    nowMs,
    prop(id: string): Value {
      const target = byId.get(id);
      if (!target || ownerOf.get(target.id) !== row.databaseId) {
        return { k: "e", code: "missing" };
      }
      return read(row, target);
    },
  });
}

export function evaluateFormula(
  source: string,
  lookup: (propId: string) => PublicCell | null,
  nowMs: number,
  datePropIds?: ReadonlySet<string>,
): PublicCell | null {
  let ast: Ast;
  try {
    ast = parseSource(source, STORED_FORMULA_LIMIT);
  } catch (error) {
    if (error instanceof ValidationError) {
      return { error: "syntax" };
    }
    throw error;
  }
  const value = evalAst(ast, {
    nowMs,
    prop(id: string): Value {
      const asDate = datePropIds ? datePropIds.has(id) : true;
      return publicToValue(lookup(id), asDate);
    },
  });
  return publish(value);
}

function publicToValue(value: PublicCell | null, asDate: boolean): Value {
  if (value === null) {
    return NULL_VALUE;
  }
  if (typeof value === "number") {
    return num(value);
  }
  if (typeof value === "boolean") {
    return bool(value);
  }
  if (typeof value === "string") {
    if (asDate) {
      const date = realDate(value);
      if (date === value) {
        return dateValue(value);
      }
    }
    return text(value);
  }
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === "string")) {
      return value.length === 0 ? NULL_VALUE : text(value.join("、"));
    }
    const titles = value
      .map((item) => (item && typeof item === "object" && "title" in item && typeof item.title === "string" ? item.title : ""))
      .filter((item) => item !== "");
    return joinNames(titles);
  }
  if ("error" in value) {
    return { k: "e", code: value.error };
  }
  return value.name ? text(value.name) : NULL_VALUE;
}

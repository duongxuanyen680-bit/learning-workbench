import { isCalendarDate, DAY_MS, todayTaipei } from "./dates";
import type { PublicCell } from "./cells";
import { parseSource, STORED_FORMULA_LIMIT, type Ast } from "./formula-syntax";
import { codePointLength } from "./values";
import { ValidationError } from "./errors";

export type Value =
  | { k: "n"; v: number }
  | { k: "s"; v: string }
  | { k: "b"; v: boolean }
  | { k: "d"; v: string }
  | { k: "z" }
  | { k: "e"; code: "type" | "divide" | "cycle" | "missing" | "syntax" };

export const NULL_VALUE: Value = { k: "z" };
export const TYPE_ERROR: Value = { k: "e", code: "type" };
const DIVIDE_ERROR: Value = { k: "e", code: "divide" };

export function isError(value: Value): value is Extract<Value, { k: "e" }> {
  return value.k === "e";
}

export function numberValue(value: number): Value {
  return { k: "n", v: value };
}

export function textValue(value: string): Value {
  return { k: "s", v: value };
}

export function boolValue(value: boolean): Value {
  return { k: "b", v: value };
}

export function dateValue(value: string): Value {
  return { k: "d", v: value };
}

function expectNumber(value: Value): Value | null {
  if (isError(value) || value.k === "z") {
    return value;
  }
  return value.k === "n" ? value : null;
}

function expectText(value: Value): Value | null {
  if (isError(value) || value.k === "z") {
    return value;
  }
  return value.k === "s" ? value : null;
}

/** 取日期或日期时间文本开头的自然日。 */
function leadingDate(value: string): string | null {
  const day = value.slice(0, 10);
  return isCalendarDate(day) ? day : null;
}

function expectDate(value: Value): Value | "bad" | null {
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
  const date = leadingDate(raw);
  return date === null ? "bad" : dateValue(date);
}

function padDate(year: number, month: number, day: number): string {
  const sign = year < 0 ? "-" : "";
  const years = String(Math.abs(year)).padStart(4, "0");
  return `${sign}${years}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function dateParts(iso: string): { y: number; m: number; d: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) {
    return null;
  }
  return { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) };
}

function shiftDate(iso: string, amount: number, unit: string): string | null {
  const parts = dateParts(iso);
  if (!parts || (unit !== "day" && unit !== "month" && unit !== "year")) {
    return null;
  }
  let { y: year, m: month, d: day } = parts;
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

function dateGap(left: string, right: string, unit: string): number | null {
  if (unit === "day") {
    return Math.round((Date.parse(`${right}T00:00:00Z`) - Date.parse(`${left}T00:00:00Z`)) / DAY_MS);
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

export function publicValue(value: Value): PublicCell | null {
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

export function evalAst(ast: Ast, ctx: EvalCtx): Value {
  if (ast.k === "num") {
    return numberValue(ast.v);
  }
  if (ast.k === "str") {
    return textValue(ast.v);
  }
  if (ast.k === "bool") {
    return boolValue(ast.v);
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
      return value.k === "b" ? boolValue(!value.v) : TYPE_ERROR;
    }
    if (value.k === "z") {
      return NULL_VALUE;
    }
    return value.k === "n" ? numberValue(-value.v) : TYPE_ERROR;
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
        return numberValue(left.v + right.v);
      }
      if (ast.op === "-") {
        return numberValue(left.v - right.v);
      }
      if (ast.op === "*") {
        return numberValue(left.v * right.v);
      }
      return numberValue(left.v / right.v);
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
      return boolValue(ast.op === "==" ? same : !same);
    }
    if (left.k === "z" || right.k === "z") {
      return boolValue(false);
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
      return boolValue(compared > 0);
    }
    if (ast.op === ">=") {
      return boolValue(compared >= 0);
    }
    if (ast.op === "<") {
      return boolValue(compared < 0);
    }
    return boolValue(compared <= 0);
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
      return boolValue(false);
    }
    if (value.k === "z") {
      seenNull = true;
      continue;
    }
    if (value.k !== "b") {
      return TYPE_ERROR;
    }
  }
  return seenNull ? NULL_VALUE : boolValue(true);
}

function evalOr(args: Ast[], ctx: EvalCtx): Value {
  let seenNull = false;
  for (const arg of args) {
    const value = evalAst(arg, ctx);
    if (isError(value)) {
      return value;
    }
    if (value.k === "b" && value.v === true) {
      return boolValue(true);
    }
    if (value.k === "z") {
      seenNull = true;
      continue;
    }
    if (value.k !== "b") {
      return TYPE_ERROR;
    }
  }
  return seenNull ? NULL_VALUE : boolValue(false);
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
    return dateValue(todayTaipei(ctx.nowMs));
  }
  if (ast.name === "abs" || ast.name === "round") {
    const value = expectNumber(args[0]!);
    if (value === null) {
      return TYPE_ERROR;
    }
    if (value.k !== "n") {
      return value;
    }
    return numberValue(ast.name === "abs" ? Math.abs(value.v) : Math.round(value.v));
  }
  if (ast.name === "min" || ast.name === "max") {
    const numbers: number[] = [];
    for (const arg of args) {
      const value = expectNumber(arg);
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
    return numberValue(ast.name === "min" ? Math.min(...numbers) : Math.max(...numbers));
  }
  if (ast.name === "mod") {
    const left = expectNumber(args[0]!);
    const right = expectNumber(args[1]!);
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
    return numberValue(left.v % right.v);
  }
  if (ast.name === "not") {
    const value = args[0]!;
    if (isError(value)) {
      return value;
    }
    if (value.k === "z") {
      return NULL_VALUE;
    }
    return value.k === "b" ? boolValue(!value.v) : TYPE_ERROR;
  }
  if (ast.name === "empty") {
    const value = args[0]!;
    if (isError(value)) {
      return value;
    }
    if (value.k === "z") {
      return boolValue(true);
    }
    if (value.k === "s") {
      return boolValue(value.v === "");
    }
    return boolValue(false);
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
    return textValue(out);
  }
  if (ast.name === "length") {
    const value = expectText(args[0]!);
    if (value === null) {
      return TYPE_ERROR;
    }
    if (value.k === "z") {
      return numberValue(0);
    }
    if (value.k !== "s") {
      return value;
    }
    return numberValue(codePointLength(value.v));
  }
  if (ast.name === "slice") {
    const value = expectText(args[0]!);
    if (value === null) {
      return TYPE_ERROR;
    }
    if (value.k === "z") {
      return NULL_VALUE;
    }
    if (value.k !== "s") {
      return value;
    }
    const start = expectNumber(args[1]!);
    const end = expectNumber(args[2]!);
    if (start === null || end === null || start.k !== "n" || end.k !== "n" || start.v < 0 || end.v < 0) {
      return TYPE_ERROR;
    }
    const chars = Array.from(value.v);
    const from = Math.min(chars.length, start.v);
    const to = Math.min(chars.length, end.v);
    return textValue(chars.slice(from, to).join(""));
  }
  if (ast.name === "contains") {
    const value = expectText(args[0]!);
    const needle = expectText(args[1]!);
    if (value === null || needle === null) {
      return TYPE_ERROR;
    }
    if (value.k === "z" || needle.k === "z") {
      return boolValue(false);
    }
    if (value.k !== "s" || needle.k !== "s") {
      return value.k === "e" ? value : needle;
    }
    return boolValue(value.v.includes(needle.v));
  }
  if (ast.name === "replace") {
    const value = expectText(args[0]!);
    const find = expectText(args[1]!);
    const replacement = expectText(args[2]!);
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
    return textValue(value.v.slice(0, at) + replacement.v + value.v.slice(at + find.v.length));
  }
  if (ast.name === "lower" || ast.name === "upper") {
    const value = expectText(args[0]!);
    if (value === null) {
      return TYPE_ERROR;
    }
    if (value.k === "z") {
      return NULL_VALUE;
    }
    if (value.k !== "s") {
      return value;
    }
    return textValue(ast.name === "lower" ? value.v.toLowerCase() : value.v.toUpperCase());
  }
  if (ast.name === "formatDate" || ast.name === "year" || ast.name === "month" || ast.name === "day") {
    const value = expectDate(args[0]!);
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
      return numberValue(parts.y);
    }
    if (ast.name === "month") {
      return numberValue(parts.m);
    }
    return numberValue(parts.d);
  }
  if (ast.name === "dateAdd" || ast.name === "dateBetween") {
    const left = expectDate(args[0]!);
    const right = ast.name === "dateAdd" ? expectNumber(args[1]!) : expectDate(args[1]!);
    const unit = expectText(args[2]!);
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
    return gap === null ? TYPE_ERROR : numberValue(gap);
  }
  return { k: "e", code: "syntax" };
}

export function joinNames(names: readonly string[]): Value {
  return names.length === 0 ? NULL_VALUE : textValue(names.join("、"));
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
  return publicValue(value);
}

function publicToValue(value: PublicCell | null, asDate: boolean): Value {
  if (value === null) {
    return NULL_VALUE;
  }
  if (typeof value === "number") {
    return numberValue(value);
  }
  if (typeof value === "boolean") {
    return boolValue(value);
  }
  if (typeof value === "string") {
    if (asDate && isCalendarDate(value)) {
      return dateValue(value);
    }
    return textValue(value);
  }
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === "string")) {
      return value.length === 0 ? NULL_VALUE : textValue(value.join("、"));
    }
    const titles = value
      .map((item) => (item && typeof item === "object" && "title" in item && typeof item.title === "string" ? item.title : ""))
      .filter((item) => item !== "");
    return joinNames(titles);
  }
  if ("error" in value) {
    return { k: "e", code: value.error };
  }
  return value.name ? textValue(value.name) : NULL_VALUE;
}

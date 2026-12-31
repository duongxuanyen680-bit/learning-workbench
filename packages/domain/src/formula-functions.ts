// 公式里能用的函数。名字、参数个数和算法都只写在下面这张表里。
import { DAY_MS, isCalendarDate, todayTaipei } from "./dates";
import { boolValue, dateValue, DIVIDE_ERROR, isError, NULL_VALUE, numberValue, textValue, TYPE_ERROR, type ErrorValue, type Value } from "./formula-values";
import { codePointLength } from "./values";

/** 参数里有错误时直接得出那个错误，函数只会收到正常的值。 */
type Arg = Exclude<Value, ErrorValue>;

export type FormulaContext = {
  nowMs: number;
  prop: (id: string) => Value;
};

type FormulaFunctionSpec = { min: number; max: number } & (
  | { run: (args: Arg[], ctx: FormulaContext) => Value }
  /** 参数用到时才算，没用到的错误不会冒出来。 */
  | { lazy: (args: (() => Value)[]) => Value }
);

/** 一个数字参数。空值得空，其他类型是类型错误。 */
function ofNumber(use: (value: number) => Value) {
  return ([value]: Arg[]) => (value!.k === "z" ? NULL_VALUE : value!.k === "n" ? use(value!.v) : TYPE_ERROR);
}

function ofText(use: (value: string) => Value, whenEmpty = NULL_VALUE) {
  return ([value]: Arg[]) => (value!.k === "z" ? whenEmpty : value!.k === "s" ? use(value!.v) : TYPE_ERROR);
}

function ofDate(use: (iso: string) => Value) {
  return ([value]: Arg[]) => {
    if (value!.k === "z") {
      return NULL_VALUE;
    }
    const iso = leadingDate(value!);
    return iso === null ? TYPE_ERROR : use(iso);
  };
}

/** 从左到右看，先遇到空值得空，先遇到别的类型是类型错误。 */
function ofNumbers(use: (values: number[]) => number) {
  return (args: Arg[]) => {
    const numbers: number[] = [];
    for (const arg of args) {
      if (arg.k !== "n") {
        return arg.k === "z" ? NULL_VALUE : TYPE_ERROR;
      }
      numbers.push(arg.v);
    }
    return numberValue(use(numbers));
  };
}

const isTextOrEmpty = (value: Arg) => value.k === "s" || value.k === "z";

/** 日期或文本开头的自然日，认不出时返回 null。 */
function leadingDate(value: Arg): string | null {
  if (value.k !== "d" && value.k !== "s") {
    return null;
  }
  const day = value.v.slice(0, 10);
  return isCalendarDate(day) ? day : null;
}

function padDate(year: number, month: number, day: number): string {
  const sign = year < 0 ? "-" : "";
  const years = String(Math.abs(year)).padStart(4, "0");
  return `${sign}${years}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** iso 已经确认是有效的自然日。 */
function dateParts(iso: string): { y: number; m: number; d: number } {
  const [y, m, d] = iso.split("-").map(Number);
  return { y: y!, m: m!, d: d! };
}

function shiftDate(iso: string, amount: number, unit: string): string | null {
  let { y: year, m: month, d: day } = dateParts(iso);
  if (unit === "day") {
    const utc = new Date(Date.UTC(year, month - 1, day + amount));
    return padDate(utc.getUTCFullYear(), utc.getUTCMonth() + 1, utc.getUTCDate());
  }
  if (unit === "year") {
    year += amount;
  } else if (unit === "month") {
    const total = year * 12 + (month - 1) + amount;
    year = Math.floor(total / 12);
    month = (((total % 12) + 12) % 12) + 1;
  } else {
    return null;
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
  if (unit === "month") {
    return (b.y - a.y) * 12 + (b.m - a.m);
  }
  return unit === "year" ? b.y - a.y : null;
}

/** 逐个看条件，遇到 stop 就定了；没定而又见过空值，结果是空。 */
function combine(args: (() => Value)[], stop: boolean): Value {
  let seenNull = false;
  for (const arg of args) {
    const value = arg();
    if (isError(value)) {
      return value;
    }
    if (value.k === "z") {
      seenNull = true;
    } else if (value.k !== "b") {
      return TYPE_ERROR;
    } else if (value.v === stop) {
      return boolValue(stop);
    }
  }
  return seenNull ? NULL_VALUE : boolValue(!stop);
}

export const FORMULA_FUNCTIONS = {
  abs: { min: 1, max: 1, run: ofNumber((value) => numberValue(Math.abs(value))) },
  round: { min: 1, max: 1, run: ofNumber((value) => numberValue(Math.round(value))) },
  min: { min: 2, max: 64, run: ofNumbers((values) => Math.min(...values)) },
  max: { min: 2, max: 64, run: ofNumbers((values) => Math.max(...values)) },
  mod: {
    min: 2,
    max: 2,
    run([left, right]) {
      if ((left!.k !== "n" && left!.k !== "z") || (right!.k !== "n" && right!.k !== "z")) {
        return TYPE_ERROR;
      }
      if (left!.k === "z" || right!.k === "z") {
        return NULL_VALUE;
      }
      return right!.v === 0 ? DIVIDE_ERROR : numberValue(left!.v % right!.v);
    },
  },
  if: {
    min: 3,
    max: 3,
    lazy([condition, yes, no]) {
      const value = condition!();
      if (isError(value)) {
        return value;
      }
      if (value.k !== "b" && value.k !== "z") {
        return TYPE_ERROR;
      }
      return value.k === "b" && value.v ? yes!() : no!();
    },
  },
  and: { min: 2, max: 64, lazy: (args) => combine(args, false) },
  or: { min: 2, max: 64, lazy: (args) => combine(args, true) },
  not: { min: 1, max: 1, run: ([value]) => (value!.k === "z" ? NULL_VALUE : value!.k === "b" ? boolValue(!value!.v) : TYPE_ERROR) },
  empty: { min: 1, max: 1, run: ([value]) => boolValue(value!.k === "z" || (value!.k === "s" && value!.v === "")) },
  concat: { min: 1, max: 64, run: (args) => textValue(args.map((arg) => (arg.k === "z" ? "" : String(arg.v))).join("")) },
  length: { min: 1, max: 1, run: ofText((value) => numberValue(codePointLength(value)), numberValue(0)) },
  slice: {
    min: 3,
    max: 3,
    run([value, start, end]) {
      if (value!.k === "z") {
        return NULL_VALUE;
      }
      if (value!.k !== "s" || start!.k !== "n" || end!.k !== "n" || start!.v < 0 || end!.v < 0) {
        return TYPE_ERROR;
      }
      return textValue(Array.from(value!.v).slice(start!.v, end!.v).join(""));
    },
  },
  contains: {
    min: 2,
    max: 2,
    run([value, needle]) {
      if (!isTextOrEmpty(value!) || !isTextOrEmpty(needle!)) {
        return TYPE_ERROR;
      }
      return boolValue(value!.k === "s" && needle!.k === "s" && value!.v.includes(needle!.v));
    },
  },
  replace: {
    min: 3,
    max: 3,
    run([value, find, replacement]) {
      if (value!.k === "z" && isTextOrEmpty(find!) && isTextOrEmpty(replacement!)) {
        return NULL_VALUE;
      }
      if (value!.k !== "s" || find!.k !== "s" || replacement!.k !== "s" || find!.v === "") {
        return TYPE_ERROR;
      }
      const at = value!.v.indexOf(find!.v);
      return at < 0 ? value! : textValue(value!.v.slice(0, at) + replacement!.v + value!.v.slice(at + find!.v.length));
    },
  },
  lower: { min: 1, max: 1, run: ofText((value) => textValue(value.toLowerCase())) },
  upper: { min: 1, max: 1, run: ofText((value) => textValue(value.toUpperCase())) },
  now: { min: 0, max: 0, run: (_args, ctx) => dateValue(todayTaipei(ctx.nowMs)) },
  dateAdd: {
    min: 3,
    max: 3,
    run([start, amount, unit]) {
      const iso = leadingDate(start!);
      if ((iso === null && start!.k !== "z") || !isTextOrEmpty(unit!)) {
        return TYPE_ERROR;
      }
      // 数量不是数字时结果是空，不报类型错误。
      if (iso === null || amount!.k !== "n") {
        return NULL_VALUE;
      }
      const next = unit!.k === "s" ? shiftDate(iso, amount!.v, unit!.v) : null;
      return next === null ? TYPE_ERROR : dateValue(next);
    },
  },
  dateBetween: {
    min: 3,
    max: 3,
    run([start, end, unit]) {
      const from = leadingDate(start!);
      const to = leadingDate(end!);
      if ((from === null && start!.k !== "z") || (to === null && end!.k !== "z") || !isTextOrEmpty(unit!)) {
        return TYPE_ERROR;
      }
      if (from === null || to === null) {
        return NULL_VALUE;
      }
      const gap = unit!.k === "s" ? dateGap(from, to, unit!.v) : null;
      return gap === null ? TYPE_ERROR : numberValue(gap);
    },
  },
  formatDate: { min: 1, max: 1, run: ofDate(dateValue) },
  year: { min: 1, max: 1, run: ofDate((iso) => numberValue(dateParts(iso).y)) },
  month: { min: 1, max: 1, run: ofDate((iso) => numberValue(dateParts(iso).m)) },
  day: { min: 1, max: 1, run: ofDate((iso) => numberValue(dateParts(iso).d)) },
  prop: { min: 1, max: 1, run: ([id], ctx) => (id!.k === "s" ? ctx.prop(id!.v) : TYPE_ERROR) },
} satisfies Record<string, FormulaFunctionSpec>;

export type FormulaFunction = keyof typeof FORMULA_FUNCTIONS;

export function isFormulaFunction(name: string): name is FormulaFunction {
  return Object.hasOwn(FORMULA_FUNCTIONS, name);
}

/** args 按需求值，调用几次就算几次。 */
export function callFormulaFunction(name: FormulaFunction, args: (() => Value)[], ctx: FormulaContext): Value {
  const spec: FormulaFunctionSpec = FORMULA_FUNCTIONS[name];
  if ("lazy" in spec) {
    return spec.lazy(args);
  }
  const values = args.map((arg) => arg());
  return values.find(isError) ?? spec.run(values as Arg[], ctx);
}

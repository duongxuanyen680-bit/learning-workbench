/** 公式计算过程里的值：数字、文本、是否、日期、空和错误。 */
export type Value =
  | { k: "n"; v: number }
  | { k: "s"; v: string }
  | { k: "b"; v: boolean }
  | { k: "d"; v: string }
  | { k: "z" }
  | { k: "e"; code: "type" | "divide" | "cycle" | "missing" | "syntax" };

export type ErrorValue = Extract<Value, { k: "e" }>;

export const NULL_VALUE: Value = { k: "z" };
export const TYPE_ERROR: Value = { k: "e", code: "type" };
export const DIVIDE_ERROR: Value = { k: "e", code: "divide" };

export function isError(value: Value): value is ErrorValue {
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

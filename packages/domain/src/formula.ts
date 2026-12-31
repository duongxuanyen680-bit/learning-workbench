import { isCalendarDate } from "./dates";
import type { PublicCell } from "./cells";
import { callFormulaFunction, type FormulaContext } from "./formula-functions";
import { parseSource, STORED_FORMULA_LIMIT, type Ast } from "./formula-syntax";
import { boolValue, dateValue, DIVIDE_ERROR, isError, NULL_VALUE, numberValue, textValue, TYPE_ERROR, type Value } from "./formula-values";
import { ValidationError } from "./errors";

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

export function evalAst(ast: Ast, ctx: FormulaContext): Value {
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
      return callFormulaFunction(ast.op === "&&" ? "and" : "or", [() => evalAst(ast.left, ctx), () => evalAst(ast.right, ctx)], ctx);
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
  return callFormulaFunction(ast.name, ast.args.map((arg) => () => evalAst(arg, ctx)), ctx);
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

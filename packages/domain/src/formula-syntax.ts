import { invalid, REFUSALS, ValidationError } from "./errors";
import { codePointLength } from "./values";

const MAX_FORMULA_SOURCE = 1000;
const MAX_FORMULA_NODES = 64;
const MAX_FORMULA_NESTING = 8;
const MAX_FORMULA_STRING = 500;

export const STORED_FORMULA_LIMIT = 4096;

export type Ast =
  | { k: "num"; v: number }
  | { k: "str"; v: string }
  | { k: "bool"; v: boolean }
  | { k: "call"; name: string; args: Ast[] }
  | { k: "unary"; op: "-" | "!"; arg: Ast }
  | { k: "bin"; op: string; left: Ast; right: Ast };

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
            invalid(REFUSALS.formulaSyntax);
          }
          value += escaped;
          index += 2;
          continue;
        }
        if (next === "\n" || next === "\r") {
          invalid(REFUSALS.formulaSyntax);
        }
        value += next;
        index += 1;
      }
      if (!closed || codePointLength(value) > MAX_FORMULA_STRING) {
        invalid(REFUSALS.formulaSyntax);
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
          invalid(REFUSALS.formulaSyntax);
        }
        end = frac + 1;
        while (end < source.length && source[end]! >= "0" && source[end]! <= "9") {
          end += 1;
        }
      }
      const text = source.slice(index, end);
      const value = Number(text);
      if (!Number.isFinite(value)) {
        invalid(REFUSALS.formulaSyntax);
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
    invalid(REFUSALS.formulaSyntax);
  }
  return tokens;
}

export function parseSource(source: string, maxCodePoints = MAX_FORMULA_SOURCE): Ast {
  if (codePointLength(source) < 1 || codePointLength(source) > maxCodePoints) {
    invalid(REFUSALS.formulaSyntax);
  }
  const tokens = tokenize(source);
  let cursor = 0;
  let nodes = 0;
  function node<T extends Ast>(value: T): T {
    nodes += 1;
    if (nodes > MAX_FORMULA_NODES) {
      invalid(REFUSALS.formulaSyntax);
    }
    return value;
  }
  function peek(): Token | null {
    return tokens[cursor] ?? null;
  }
  function eat(): Token {
    const token = tokens[cursor];
    if (!token) {
      invalid(REFUSALS.formulaSyntax);
    }
    cursor += 1;
    return token;
  }
  function parseCall(name: string, depth: number): Ast {
    if (depth > MAX_FORMULA_NESTING) {
      invalid(REFUSALS.formulaSyntax);
    }
    const spec = FUNCTIONS[name];
    if (!spec) {
      invalid(REFUSALS.formulaSyntax);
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
      invalid(REFUSALS.formulaSyntax);
    }
    return node({ k: "call", name, args });
  }
  function parsePrimary(depth: number): Ast {
    const token = peek();
    if (!token) {
      invalid(REFUSALS.formulaSyntax);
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
          invalid(REFUSALS.formulaSyntax);
        }
        return node({ k: "bool", v: token.v === "true" });
      }
      if (peek()?.t === "lp") {
        return parseCall(token.v, depth + 1);
      }
      invalid(REFUSALS.formulaSyntax);
    }
    if (token.t === "lp") {
      eat();
      const inner = parseOr(depth);
      if (eat().t !== "rp") {
        invalid(REFUSALS.formulaSyntax);
      }
      return inner;
    }
    invalid(REFUSALS.formulaSyntax);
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
    invalid(REFUSALS.formulaSyntax);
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
        invalid(REFUSALS.formulaSyntax);
      }
      return id;
    },
    MAX_FORMULA_SOURCE,
  );
  if (codePointLength(stored) > STORED_FORMULA_LIMIT) {
    invalid(REFUSALS.formulaSyntax);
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

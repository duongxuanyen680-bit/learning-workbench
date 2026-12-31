import { propertyOption, type DatabaseProperty } from "./properties";
import { evalAst, joinNames, publicValue } from "./formula";
import { boolValue, dateValue, isError, NULL_VALUE, numberValue, textValue, TYPE_ERROR, type Value } from "./formula-values";
import type { RelationLink, PublicCell } from "./cells";
import { formulaPropIds, parseSource, STORED_FORMULA_LIMIT, type Ast } from "./formula-syntax";
import { ValidationError } from "./errors";

export const MAX_FORMULA_HOPS = 8;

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

type LinkedPage = { title: string; databaseId: string };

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

function leafValue(row: FormulaRow, property: DatabaseProperty, live: ReadonlyMap<string, LinkedPage>): Value {
  if (property.type === "created_time") {
    return textValue(row.createdAt);
  }
  if (property.type === "edited_time") {
    return textValue(row.updatedAt);
  }
  if (property.type === "checkbox") {
    const cell = row.cells.get(property.id);
    return boolValue(cell?.kind === "checkbox" ? cell.checked : false);
  }
  const cell = row.cells.get(property.id);
  if (!cell) {
    return NULL_VALUE;
  }
  if (property.type === "text" || property.type === "url" || property.type === "email" || property.type === "phone") {
    return cell.kind === "text" ? textValue(cell.text) : NULL_VALUE;
  }
  if (property.type === "number") {
    return cell.kind === "number" ? numberValue(cell.number) : NULL_VALUE;
  }
  if (property.type === "date") {
    return cell.kind === "date" ? dateValue(cell.date) : NULL_VALUE;
  }
  if (property.type === "select" || property.type === "status") {
    if (cell.kind !== "option") {
      return NULL_VALUE;
    }
    const name = propertyOption(property, cell.optionId)?.name;
    return name === undefined ? NULL_VALUE : textValue(name);
  }
  if (property.type === "multi_select") {
    if (cell.kind !== "options") {
      return NULL_VALUE;
    }
    return joinNames(cell.optionIds.flatMap((id) => propertyOption(property, id)?.name ?? []));
  }
  if (property.type === "file") {
    return cell.kind === "file" && cell.name !== null && cell.name !== "" ? textValue(cell.name) : NULL_VALUE;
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

function relationLinks(row: FormulaRow, property: DatabaseProperty, live: ReadonlyMap<string, LinkedPage>): RelationLink[] {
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
    return numberValue(linked.length);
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
    return numberValue(Math.round((hits / linked.length) * 100));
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
      return numberValue(numbers.reduce((total, value) => total + value, 0));
    }
    return numbers.length === 0 ? NULL_VALUE : numberValue(numbers.reduce((total, value) => total + value, 0) / numbers.length);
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
  live: ReadonlyMap<string, LinkedPage>,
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
          cells.set(property.id, publicValue(read(row, property)));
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

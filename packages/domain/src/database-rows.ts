import type { PublicCell, CellValue } from "./cells";
import { propertyRule, propertyOption, type DatabaseProperty } from "./properties";
import { isFilterGroup, type ViewFilter, type FilterNode, type ViewConfig } from "./views";

export type DatabaseQueryRow = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  cells: Record<string, PublicCell | null>;
};

export type LoadedRow = {
  id: string;
  title: string;
  sortKey: string;
  createdAt: string;
  updatedAt: string;
  createdAtMs: number;
  updatedAtMs: number;
  cells: ReadonlyMap<string, CellValue>;
};

type SortToken =
  | { empty: true }
  | { empty: false; kind: "number"; number: number }
  | { empty: false; kind: "text"; text: string }
  | { empty: false; kind: "bool"; checked: boolean };

function isEmpty(row: LoadedRow, property: DatabaseProperty): boolean {
  if (property.type === "checkbox" || property.type === "created_time" || property.type === "edited_time") {
    return false;
  }
  const cell = row.cells.get(property.id);
  if (!cell) {
    return true;
  }
  if (cell.kind === "relation") {
    return cell.pageIds.length === 0;
  }
  return cell.kind === "options" && cell.optionIds.length === 0;
}

function isComputedEmpty(value: PublicCell | null): boolean {
  if (value === null) {
    return true;
  }
  if (typeof value === "string") {
    return value === "";
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return false;
  }
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  return "error" in value;
}

function matchesComputed(property: DatabaseProperty, filter: ViewFilter, value: PublicCell | null): boolean {
  const kind = propertyRule(property.type).operators[filter.operator];
  if (!kind) {
    return false;
  }
  if (kind === "none") {
    const empty = isComputedEmpty(value);
    return filter.operator === "is_empty" ? empty : !empty;
  }
  if (kind === "number" && typeof value === "number" && typeof filter.value === "number") {
    if (filter.operator === "eq") {
      return value === filter.value;
    }
    if (filter.operator === "gt") {
      return value > filter.value;
    }
    if (filter.operator === "lt") {
      return value < filter.value;
    }
  }
  if (kind === "text" && typeof value === "string" && typeof filter.value === "string") {
    if (filter.operator === "equals") {
      return value === filter.value;
    }
    if (filter.operator === "contains") {
      return value.includes(filter.value);
    }
  }
  return false;
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function rowDay(row: LoadedRow, property: DatabaseProperty): string | null {
  if (property.type === "created_time") {
    return utcDay(row.createdAtMs);
  }
  if (property.type === "edited_time") {
    return utcDay(row.updatedAtMs);
  }
  const cell = row.cells.get(property.id);
  if (!cell || cell.kind !== "date") {
    return null;
  }
  return cell.date;
}

function checked(row: LoadedRow, property: DatabaseProperty): boolean {
  const cell = row.cells.get(property.id);
  return cell !== undefined && cell.kind === "checkbox" ? cell.checked : false;
}

function matches(
  row: LoadedRow,
  property: DatabaseProperty,
  filter: ViewFilter,
  computed?: ReadonlyMap<string, PublicCell | null>,
): boolean {
  if (property.type === "relation" || property.type === "formula" || property.type === "rollup") {
    return matchesComputed(property, filter, computed?.get(property.id) ?? null);
  }
  const kind = propertyRule(property.type).operators[filter.operator];
  if (!kind) {
    return false;
  }
  if (kind === "none") {
    const empty = isEmpty(row, property);
    return filter.operator === "is_empty" ? empty : !empty;
  }
  if (property.type === "checkbox") {
    return checked(row, property) === filter.value;
  }
  if (kind === "date") {
    const day = rowDay(row, property);
    if (day === null || typeof filter.value !== "string") {
      return false;
    }
    if (filter.operator === "on") {
      return day === filter.value;
    }
    if (filter.operator === "before") {
      return day < filter.value;
    }
    return day > filter.value;
  }
  if (isEmpty(row, property)) {
    return filter.operator === "is_not";
  }
  const cell = row.cells.get(property.id);
  if (!cell) {
    return filter.operator === "is_not";
  }
  if (filter.operator === "equals" && cell.kind === "text") {
    return cell.text === filter.value;
  }
  if (filter.operator === "contains" && cell.kind === "text" && typeof filter.value === "string") {
    return cell.text.includes(filter.value);
  }
  if (cell.kind === "number" && typeof filter.value === "number") {
    if (filter.operator === "eq") {
      return cell.number === filter.value;
    }
    if (filter.operator === "gt") {
      return cell.number > filter.value;
    }
    if (filter.operator === "lt") {
      return cell.number < filter.value;
    }
  }
  if (cell.kind === "option" && typeof filter.value === "string") {
    if (filter.operator === "is") {
      return cell.optionId === filter.value;
    }
    if (filter.operator === "is_not") {
      return cell.optionId !== filter.value;
    }
  }
  if (cell.kind === "options" && filter.operator === "contains" && typeof filter.value === "string") {
    return cell.optionIds.includes(filter.value);
  }
  return false;
}

function relationText(value: PublicCell): string {
  if (!Array.isArray(value) || value.length === 0) {
    return "";
  }
  if (typeof value[0] === "string") {
    return value.join("、");
  }
  return value
    .map((item) => (typeof item === "string" ? item : item.title))
    .join("、");
}

function sortToken(row: LoadedRow, property: DatabaseProperty, computed?: ReadonlyMap<string, PublicCell | null>): SortToken {
  if (property.type === "relation" || property.type === "formula" || property.type === "rollup") {
    const value = computed?.get(property.id) ?? null;
    if (isComputedEmpty(value) || value === null) {
      return { empty: true };
    }
    if (typeof value === "number") {
      return { empty: false, kind: "number", number: value };
    }
    if (typeof value === "boolean") {
      return { empty: false, kind: "bool", checked: value };
    }
    if (typeof value === "string") {
      return { empty: false, kind: "text", text: value };
    }
    if (Array.isArray(value)) {
      const text = relationText(value);
      return text === "" ? { empty: true } : { empty: false, kind: "text", text };
    }
    return { empty: true };
  }
  if (isEmpty(row, property)) {
    return { empty: true };
  }
  if (property.type === "created_time") {
    return { empty: false, kind: "number", number: row.createdAtMs };
  }
  if (property.type === "edited_time") {
    return { empty: false, kind: "number", number: row.updatedAtMs };
  }
  if (property.type === "checkbox") {
    return { empty: false, kind: "bool", checked: checked(row, property) };
  }
  const cell = row.cells.get(property.id);
  if (!cell) {
    return { empty: true };
  }
  if (cell.kind === "number") {
    return { empty: false, kind: "number", number: cell.number };
  }
  if (cell.kind === "text" || cell.kind === "date") {
    return { empty: false, kind: "text", text: cell.kind === "text" ? cell.text : cell.date };
  }
  if (cell.kind === "option") {
    return { empty: false, kind: "text", text: propertyOption(property, cell.optionId)?.name ?? cell.optionId };
  }
  if (cell.kind === "options") {
    return { empty: false, kind: "text", text: cell.optionIds.map((id) => propertyOption(property, id)?.name ?? id).join(",") };
  }
  if (cell.kind === "file") {
    return { empty: false, kind: "text", text: cell.name ?? cell.fileId };
  }
  if (cell.kind === "relation") {
    return cell.pageIds.length === 0 ? { empty: true } : { empty: false, kind: "text", text: cell.pageIds.join("、") };
  }
  return { empty: false, kind: "bool", checked: cell.checked };
}

function compareTokens(left: SortToken, right: SortToken, direction: "asc" | "desc"): number {
  if (left.empty || right.empty) {
    if (left.empty && right.empty) {
      return 0;
    }
    return left.empty ? 1 : -1;
  }
  let compared = 0;
  if (left.kind === "number" && right.kind === "number") {
    compared = left.number < right.number ? -1 : left.number > right.number ? 1 : 0;
  } else if (left.kind === "bool" && right.kind === "bool") {
    compared = Number(left.checked) - Number(right.checked);
  } else if (left.kind === "text" && right.kind === "text") {
    compared = left.text < right.text ? -1 : left.text > right.text ? 1 : 0;
  }
  return direction === "desc" ? -compared : compared;
}

function matchNode(
  row: LoadedRow,
  byId: ReadonlyMap<string, DatabaseProperty>,
  node: FilterNode,
  computed?: ReadonlyMap<string, PublicCell | null>,
): boolean {
  if (isFilterGroup(node)) {
    const checks = node.items.map((item) => matchNode(row, byId, item, computed));
    return node.op === "or" ? checks.some(Boolean) : checks.every(Boolean);
  }
  const property = byId.get(node.propertyId);
  return property ? matches(row, property, node, computed) : false;
}

function rowMatches(
  row: LoadedRow,
  byId: ReadonlyMap<string, DatabaseProperty>,
  config: ViewConfig,
  computed?: ReadonlyMap<string, PublicCell | null>,
): boolean {
  if (config.filter) {
    return matchNode(row, byId, config.filter, computed);
  }
  return config.filters.every((filter) => {
    const property = byId.get(filter.propertyId);
    return property ? matches(row, property, filter, computed) : false;
  });
}

export function orderRows(
  rows: readonly LoadedRow[],
  properties: readonly DatabaseProperty[],
  config: ViewConfig,
  computed?: ReadonlyMap<string, ReadonlyMap<string, PublicCell | null>>,
): LoadedRow[] {
  const byId = new Map(properties.map((property) => [property.id, property]));
  const filtered = rows.filter((row) => rowMatches(row, byId, config, computed?.get(row.id)));
  const ordered = filtered.slice();
  ordered.sort((left, right) => {
    for (const sort of config.sorts) {
      const property = byId.get(sort.propertyId);
      if (!property) {
        continue;
      }
      const compared = compareTokens(
        sortToken(left, property, computed?.get(left.id)),
        sortToken(right, property, computed?.get(right.id)),
        sort.direction,
      );
      if (compared !== 0) {
        return compared;
      }
    }
    if (config.sorts.length === 0 && left.sortKey !== right.sortKey) {
      return left.sortKey < right.sortKey ? -1 : 1;
    }
    if (left.id < right.id) {
      return -1;
    }
    if (left.id > right.id) {
      return 1;
    }
    return 0;
  });
  return ordered;
}

function publicCell(row: LoadedRow, property: DatabaseProperty, computed?: ReadonlyMap<string, PublicCell | null>): PublicCell | null {
  if (property.type === "relation") {
    const value = computed?.get(property.id);
    return Array.isArray(value) ? value : [];
  }
  if (property.type === "formula" || property.type === "rollup") {
    return computed?.get(property.id) ?? null;
  }
  if (property.type === "created_time") {
    return row.createdAt;
  }
  if (property.type === "edited_time") {
    return row.updatedAt;
  }
  if (property.type === "checkbox") {
    return checked(row, property);
  }
  if (property.type === "multi_select") {
    const multi = row.cells.get(property.id);
    return multi !== undefined && multi.kind === "options" ? multi.optionIds : [];
  }
  const cell = row.cells.get(property.id);
  if (!cell) {
    return null;
  }
  if (cell.kind === "text") {
    return cell.text;
  }
  if (cell.kind === "number") {
    return cell.number;
  }
  if (cell.kind === "option") {
    return cell.optionId;
  }
  if (cell.kind === "options") {
    return cell.optionIds;
  }
  if (cell.kind === "date") {
    return cell.date;
  }
  if (cell.kind === "checkbox") {
    return cell.checked;
  }
  if (cell.kind === "relation") {
    return [];
  }
  return { fileId: cell.fileId, name: cell.name };
}

export function toPublicRow(
  row: LoadedRow,
  properties: readonly DatabaseProperty[],
  computed?: ReadonlyMap<string, PublicCell | null>,
): DatabaseQueryRow {
  const cells: Record<string, PublicCell | null> = {};
  for (const property of properties) {
    cells[property.id] = publicCell(row, property, computed);
  }
  return {
    id: row.id,
    title: row.title,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    cells,
  };
}

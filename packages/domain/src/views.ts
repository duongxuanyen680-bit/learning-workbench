import { propertyRule, type ValueKind, type DatabaseProperty } from "./properties";
import { hasControlCharacter, codePointLength, readRecord, utf8ByteLength } from "./values";
import { MAX_TEXT_VALUE, parseFiniteNumber, parseDate, optionIdOk } from "./cells";
import { invalid, ValidationError } from "./errors";
import { parseRowId } from "./ids";

export const MAX_FILTER_DEPTH = 3;
export const MAX_FILTER_NODES = 30;
const MAX_VIEW_JSON_BYTES = 8192;

export type ViewFilter = {
  propertyId: string;
  operator: string;
  value?: string | number | boolean;
};

export type ViewSort = {
  propertyId: string;
  direction: "asc" | "desc";
};

export const VIEW_TYPES = ["table", "board", "list", "gallery", "calendar"] as const;
export type ViewType = (typeof VIEW_TYPES)[number];

const VIEW_TYPE_SET = new Set<string>(VIEW_TYPES);

export function isViewType(value: string): value is ViewType {
  return VIEW_TYPE_SET.has(value);
}

export type FilterGroup = {
  op: "and" | "or";
  items: FilterNode[];
};

export type FilterNode = ViewFilter | FilterGroup;

export type ViewConfig = {
  filters: ViewFilter[];
  sorts: ViewSort[];
  type?: ViewType;
  groupPropertyId?: string | null;
  coverPropertyId?: string | null;
  datePropertyId?: string | null;
  filter?: FilterGroup | null;
};

function filterValue(kind: ValueKind, value: unknown, property: DatabaseProperty): string | number | boolean {
  if (kind === "text") {
    if (typeof value !== "string" || hasControlCharacter(value) || codePointLength(value) < 1 || codePointLength(value) > MAX_TEXT_VALUE) {
      invalid("Invalid view");
    }
    return value;
  }
  if (kind === "number") {
    return parseFiniteNumber(value);
  }
  if (kind === "date") {
    return parseDate(value);
  }
  if (kind === "boolean") {
    if (typeof value !== "boolean") {
      invalid("Invalid view");
    }
    return value;
  }
  if (typeof value !== "string" || !optionIdOk(property.options, value)) {
    invalid("Invalid view");
  }
  return value;
}

function parseFilter(value: unknown, byId: ReadonlyMap<string, DatabaseProperty>): ViewFilter {
  const body = readRecord(value, "Invalid view");
  if (typeof body.operator !== "string") {
    invalid("Invalid view");
  }
  const propertyId = parseRowId(body.propertyId);
  const property = byId.get(propertyId);
  if (!property) {
    invalid("Invalid view");
  }
  const kind = propertyRule(property.type).operators[body.operator];
  if (!kind) {
    invalid("Invalid view");
  }
  if (kind === "none") {
    if ("value" in body) {
      invalid("Invalid view");
    }
    return { propertyId, operator: body.operator };
  }
  if (!("value" in body)) {
    invalid("Invalid view");
  }
  return { propertyId, operator: body.operator, value: filterValue(kind, body.value, property) };
}

function parseSort(value: unknown, byId: ReadonlyMap<string, DatabaseProperty>): ViewSort {
  const body = readRecord(value, "Invalid view");
  const propertyId = parseRowId(body.propertyId);
  if (!byId.has(propertyId) || (body.direction !== "asc" && body.direction !== "desc")) {
    invalid("Invalid view");
  }
  return { propertyId, direction: body.direction };
}

function owns(body: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, key);
}

export function isFilterGroup(node: FilterNode): node is FilterGroup {
  return "items" in node;
}

function parseFilterGroup(
  value: unknown,
  byId: ReadonlyMap<string, DatabaseProperty>,
  depth: number,
  counter: { n: number },
): FilterGroup {
  if (depth > MAX_FILTER_DEPTH) {
    invalid("Invalid view");
  }
  const body = readRecord(value, "Invalid view");
  if ((body.op !== "and" && body.op !== "or") || !Array.isArray(body.items) || body.items.length === 0) {
    invalid("Invalid view");
  }
  counter.n += 1;
  if (counter.n > MAX_FILTER_NODES) {
    invalid("Invalid view");
  }
  const items: FilterNode[] = [];
  for (const item of body.items) {
    const record = readRecord(item, "Invalid view");
    if ("op" in record || "items" in record) {
      if (depth === MAX_FILTER_DEPTH) {
        invalid("Invalid view");
      }
      items.push(parseFilterGroup(item, byId, depth + 1, counter));
      continue;
    }
    counter.n += 1;
    if (counter.n > MAX_FILTER_NODES) {
      invalid("Invalid view");
    }
    items.push(parseFilter(item, byId));
  }
  return { op: body.op, items };
}

function parseOptionalProperty(
  body: Record<string, unknown>,
  key: string,
  byId: ReadonlyMap<string, DatabaseProperty>,
  allow: (property: DatabaseProperty) => boolean,
): string | null | undefined {
  if (!owns(body, key)) {
    return undefined;
  }
  if (body[key] === null) {
    return null;
  }
  const id = parseRowId(body[key]);
  const property = byId.get(id);
  if (!property || !allow(property)) {
    invalid("Invalid view");
  }
  return id;
}

export function parseViewConfig(value: unknown, properties: readonly DatabaseProperty[]): ViewConfig {
  const body = readRecord(value, "Invalid view");
  if (!Array.isArray(body.filters) || !Array.isArray(body.sorts)) {
    invalid("Invalid view");
  }
  const byId = new Map(properties.map((property) => [property.id, property]));
  const config: ViewConfig = {
    filters: body.filters.map((item) => parseFilter(item, byId)),
    sorts: body.sorts.map((item) => parseSort(item, byId)),
  };
  if (owns(body, "type")) {
    if (typeof body.type !== "string" || !isViewType(body.type)) {
      invalid("Invalid view");
    }
    config.type = body.type;
  }
  const groupPropertyId = parseOptionalProperty(
    body,
    "groupPropertyId",
    byId,
    (property) => property.type === "select" || property.type === "status",
  );
  if (groupPropertyId !== undefined) {
    config.groupPropertyId = groupPropertyId;
  }
  const coverPropertyId = parseOptionalProperty(body, "coverPropertyId", byId, (property) => property.type === "file");
  if (coverPropertyId !== undefined) {
    config.coverPropertyId = coverPropertyId;
  }
  const datePropertyId = parseOptionalProperty(body, "datePropertyId", byId, (property) => property.type === "date");
  if (datePropertyId !== undefined) {
    config.datePropertyId = datePropertyId;
  }
  if (owns(body, "filter")) {
    config.filter = body.filter === null ? null : parseFilterGroup(body.filter, byId, 1, { n: 0 });
  }
  if (utf8ByteLength(viewJson(config)) > MAX_VIEW_JSON_BYTES) {
    invalid("Invalid view");
  }
  return config;
}

export function readViewConfig(stored: unknown, properties: readonly DatabaseProperty[]): ViewConfig {
  try {
    return parseViewConfig(stored, properties);
  } catch (error) {
    if (error instanceof ValidationError) {
      return { filters: [], sorts: [] };
    }
    throw error;
  }
}

function filterNodeCount(node: FilterNode): number {
  if (!isFilterGroup(node)) {
    return 1;
  }
  let count = 1;
  for (const item of node.items) {
    count += filterNodeCount(item);
  }
  return count;
}

function filterGroupDepth(node: FilterNode): number {
  if (!isFilterGroup(node)) {
    return 0;
  }
  let nested = 0;
  for (const item of node.items) {
    nested = Math.max(nested, filterGroupDepth(item));
  }
  return 1 + nested;
}

function filterTreeFits(tree: FilterGroup): boolean {
  return filterGroupDepth(tree) <= MAX_FILTER_DEPTH && filterNodeCount(tree) <= MAX_FILTER_NODES;
}

/** 只有一层并且全部满足的条件存成平铺列表，其他存成条件树。 */
export function publishFilterTree(tree: FilterGroup): { filters: ViewFilter[]; filter: FilterGroup | null } {
  if (tree.op === "and" && tree.items.every((item) => !isFilterGroup(item))) {
    return { filters: tree.items.filter((item): item is ViewFilter => !isFilterGroup(item)), filter: null };
  }
  return { filters: [], filter: tree };
}

export function appendViewFilter(
  config: { filters: readonly ViewFilter[]; filter?: FilterGroup | null },
  leaf: ViewFilter,
): { filters: ViewFilter[]; filter?: FilterGroup | null } | null {
  const tree = config.filter ?? null;
  if (!tree) {
    return { filters: [...config.filters, leaf] };
  }
  const extras: FilterNode[] = [...config.filters, leaf];
  const next: FilterGroup = tree.op === "and" ? { op: "and", items: [...tree.items, ...extras] } : { op: "and", items: [tree, ...extras] };
  if (!filterTreeFits(next)) {
    return null;
  }
  return publishFilterTree(next);
}

export function replaceViewFilterLeaf(
  config: { filter?: FilterGroup | null },
  index: number,
  leaf: ViewFilter,
): { filters: ViewFilter[]; filter: FilterGroup | null } | null {
  const tree = config.filter;
  if (!tree || tree.op !== "and") {
    return null;
  }
  const current = tree.items[index];
  if (!current || isFilterGroup(current)) {
    return null;
  }
  const items = tree.items.map((item, itemIndex) => (itemIndex === index ? leaf : item));
  const next: FilterGroup = { op: "and", items };
  if (!filterTreeFits(next)) {
    return null;
  }
  return publishFilterTree(next);
}

export function removeViewFilterLeaf(
  config: { filter?: FilterGroup | null },
  index: number,
): { filters: ViewFilter[]; filter: FilterGroup | null } | null {
  const tree = config.filter;
  if (!tree || tree.op !== "and") {
    return null;
  }
  const current = tree.items[index];
  if (!current || isFilterGroup(current)) {
    return null;
  }
  const items = tree.items.filter((_, itemIndex) => itemIndex !== index);
  if (items.length === 0) {
    return { filters: [], filter: null };
  }
  return publishFilterTree({ op: "and", items });
}

function filterJson(filter: ViewFilter): ViewFilter {
  return filter.value === undefined
    ? { propertyId: filter.propertyId, operator: filter.operator }
    : { propertyId: filter.propertyId, operator: filter.operator, value: filter.value };
}

function groupJson(group: FilterGroup): FilterGroup {
  return {
    op: group.op,
    items: group.items.map((item) => (isFilterGroup(item) ? groupJson(item) : filterJson(item))),
  };
}

export function viewJson(config: ViewConfig): string {
  const payload: ViewConfig = {
    filters: config.filters.map((filter) => filterJson(filter)),
    sorts: config.sorts,
  };
  if (config.type !== undefined) {
    payload.type = config.type;
  }
  if (config.groupPropertyId !== undefined) {
    payload.groupPropertyId = config.groupPropertyId;
  }
  if (config.coverPropertyId !== undefined) {
    payload.coverPropertyId = config.coverPropertyId;
  }
  if (config.datePropertyId !== undefined) {
    payload.datePropertyId = config.datePropertyId;
  }
  if (config.filter !== undefined) {
    payload.filter = config.filter === null ? null : groupJson(config.filter);
  }
  return JSON.stringify(payload);
}

function stripGroup(group: FilterGroup, propertyId: string): FilterGroup | null {
  const items: FilterNode[] = [];
  for (const item of group.items) {
    if (isFilterGroup(item)) {
      const child = stripGroup(item, propertyId);
      if (child) {
        items.push(child);
      }
      continue;
    }
    if (item.propertyId !== propertyId) {
      items.push(item);
    }
  }
  if (items.length === 0) {
    return null;
  }
  return { op: group.op, items };
}

function keptId(current: string | null | undefined, propertyId: string): string | null | undefined {
  if (current === undefined) {
    return undefined;
  }
  return current === propertyId ? null : current;
}

export function viewWithoutProperty(config: ViewConfig, propertyId: string): ViewConfig {
  const next: ViewConfig = {
    filters: config.filters.filter((filter) => filter.propertyId !== propertyId),
    sorts: config.sorts.filter((sort) => sort.propertyId !== propertyId),
  };
  if (config.type !== undefined) {
    next.type = config.type;
  }
  const groupPropertyId = keptId(config.groupPropertyId, propertyId);
  if (groupPropertyId !== undefined) {
    next.groupPropertyId = groupPropertyId;
  }
  const coverPropertyId = keptId(config.coverPropertyId, propertyId);
  if (coverPropertyId !== undefined) {
    next.coverPropertyId = coverPropertyId;
  }
  const datePropertyId = keptId(config.datePropertyId, propertyId);
  if (datePropertyId !== undefined) {
    next.datePropertyId = datePropertyId;
  }
  if (config.filter !== undefined) {
    next.filter = config.filter === null ? null : stripGroup(config.filter, propertyId);
  }
  return next;
}

import { ROW_ID_PATTERN, ValidationError, parsePageTitle, parseRowId } from "./index";

declare const TextEncoder: {
  new (): { encode(input?: string): Uint8Array };
};

declare const URL: {
  new (url: string): { protocol: string; username: string; password: string };
};

export const PROPERTY_TYPES = [
  "text",
  "number",
  "select",
  "multi_select",
  "status",
  "date",
  "checkbox",
  "url",
  "email",
  "phone",
  "file",
  "created_time",
  "edited_time",
  "relation",
  "rollup",
  "formula",
] as const;

export const ROLLUP_FNS = ["count", "sum", "average", "min", "max", "percent"] as const;
export type RollupFn = (typeof ROLLUP_FNS)[number];

const ROLLUP_FN_SET = new Set<string>(ROLLUP_FNS);

export type PropertyType = (typeof PROPERTY_TYPES)[number];

export const PLACEMENTS = ["page", "inline"] as const;
export type Placement = (typeof PLACEMENTS)[number];

export const STATUS_GROUPS = ["todo", "doing", "done"] as const;
export type StatusGroup = (typeof STATUS_GROUPS)[number];

export const MAX_PROPERTIES = 40;
export const MAX_OPTIONS = 100;
export const MAX_PROPERTY_NAME = 80;
export const MAX_TEXT_VALUE = 2000;
export const MAX_URL_LENGTH = 2000;
export const MAX_EMAIL_LENGTH = 200;
export const MAX_PHONE_LENGTH = 40;
export const MAX_NUMBER = 1e15;
export const MAX_VALUE_JSON_BYTES = 8192;
export const MAX_RELATION_LINKS = 100;
const MAX_FILTER_DEPTH = 3;
const MAX_FILTER_NODES = 30;
const MAX_VIEW_JSON_BYTES = 8192;

const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const PHONE_PATTERN = /^[0-9+\-() ]+$/;

type ValueKind = "none" | "text" | "number" | "option" | "date" | "boolean";

type PropertyRule = {
  writable: boolean;
  options: "none" | "select" | "status";
  operators: Record<string, ValueKind>;
};

// One table owns operators, whether a value is writable, and whether options exist.
const PROPERTY_RULES: Record<PropertyType, PropertyRule> = {
  text: {
    writable: true,
    options: "none",
    operators: { equals: "text", contains: "text", is_empty: "none", is_not_empty: "none" },
  },
  number: {
    writable: true,
    options: "none",
    operators: { eq: "number", gt: "number", lt: "number", is_empty: "none" },
  },
  select: {
    writable: true,
    options: "select",
    operators: { is: "option", is_not: "option", is_empty: "none" },
  },
  multi_select: {
    writable: true,
    options: "select",
    operators: { contains: "option", is_empty: "none" },
  },
  status: {
    writable: true,
    options: "status",
    operators: { is: "option", is_not: "option", is_empty: "none" },
  },
  date: {
    writable: true,
    options: "none",
    operators: { on: "date", before: "date", after: "date", is_empty: "none" },
  },
  checkbox: {
    writable: true,
    options: "none",
    operators: { is: "boolean" },
  },
  url: {
    writable: true,
    options: "none",
    operators: { equals: "text", contains: "text", is_empty: "none", is_not_empty: "none" },
  },
  email: {
    writable: true,
    options: "none",
    operators: { equals: "text", contains: "text", is_empty: "none", is_not_empty: "none" },
  },
  phone: {
    writable: true,
    options: "none",
    operators: { equals: "text", contains: "text", is_empty: "none", is_not_empty: "none" },
  },
  file: {
    writable: true,
    options: "none",
    operators: { is_empty: "none", is_not_empty: "none" },
  },
  created_time: {
    writable: false,
    options: "none",
    operators: { on: "date", before: "date", after: "date" },
  },
  edited_time: {
    writable: false,
    options: "none",
    operators: { on: "date", before: "date", after: "date" },
  },
  relation: {
    writable: true,
    options: "none",
    operators: { is_empty: "none", is_not_empty: "none" },
  },
  rollup: {
    writable: false,
    options: "none",
    operators: {
      is_empty: "none",
      is_not_empty: "none",
      eq: "number",
      gt: "number",
      lt: "number",
      equals: "text",
      contains: "text",
    },
  },
  formula: {
    writable: false,
    options: "none",
    operators: {
      is_empty: "none",
      is_not_empty: "none",
      eq: "number",
      gt: "number",
      lt: "number",
      equals: "text",
      contains: "text",
    },
  },
};

const PROPERTY_TYPE_SET = new Set<string>(PROPERTY_TYPES);

export type PublicOption = {
  id: string;
  name: string;
  group?: StatusGroup;
};

export type RelationConfig = {
  targetDatabaseId: string;
  twoWay: boolean;
  reversePropertyId: string | null;
};

export type RollupConfig = {
  relationPropertyId: string;
  targetPropertyId: string | null;
  fn: RollupFn;
};

export type FormulaConfig = {
  source: string;
};

export type RelationLink = {
  pageId: string;
  title: string;
};

export type FormulaErrorCode = "type" | "divide" | "cycle" | "missing" | "syntax";

export type DatabaseProperty = {
  id: string;
  name: string;
  type: PropertyType;
  options: PublicOption[];
  relation: RelationConfig | null;
  rollup: RollupConfig | null;
  formula: FormulaConfig | null;
};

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

export type DatabaseCreate = {
  pageId: string;
  placement: Placement;
};

export type DatabaseCreated = {
  id: string;
  pageId: string;
  placement: Placement;
};

export type DatabaseDetail = DatabaseCreated & {
  properties: DatabaseProperty[];
  filters: ViewFilter[];
  sorts: ViewSort[];
  type: ViewType;
  groupPropertyId: string | null;
  coverPropertyId: string | null;
  datePropertyId: string | null;
  filter: FilterGroup | null;
};

export type OptionDraft = {
  id: string | null;
  name: string;
  group: StatusGroup | null;
};

export type PropertyCreate = {
  name: string;
  type: PropertyType;
  options: OptionDraft[];
  relation: { targetDatabaseId: string; twoWay: boolean } | null;
  rollup: RollupConfig | null;
  formula: FormulaConfig | null;
};

export type PropertyPatch = {
  name: string | null;
  options: OptionDraft[] | null;
  relation: { twoWay: boolean } | null;
  rollup: RollupConfig | null;
  formula: FormulaConfig | null;
};

export type CellRequest = {
  propertyId: string;
  value: unknown;
};

export type EncodedCell = {
  clear: boolean;
  json: string | null;
  fileId: string | null;
};

export type PublicCell =
  | string
  | number
  | boolean
  | string[]
  | RelationLink[]
  | { fileId: string; name: string | null }
  | { error: FormulaErrorCode };

export type DatabaseQueryRow = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  cells: Record<string, PublicCell | null>;
};

type CellValue =
  | { kind: "text"; text: string }
  | { kind: "number"; number: number }
  | { kind: "option"; optionId: string }
  | { kind: "options"; optionIds: string[] }
  | { kind: "date"; date: string }
  | { kind: "checkbox"; checked: boolean }
  | { kind: "file"; fileId: string; name: string | null }
  | { kind: "relation"; pageIds: string[] };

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

function invalid(message: string): never {
  throw new ValidationError(message);
}

function plain(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function codePoints(value: string): number {
  return Array.from(value).length;
}

function propertyRule(type: PropertyType): PropertyRule {
  return PROPERTY_RULES[type];
}

export function filterOperators(type: PropertyType): { operator: string; value: ValueKind }[] {
  const operators = propertyRule(type).operators;
  return Object.keys(operators).map((operator) => ({
    operator,
    value: operators[operator] ?? "none",
  }));
}

export function propertyWritable(type: PropertyType): boolean {
  return propertyRule(type).writable;
}

export type PageDatabaseLink =
  | { role: "host"; id: string; pageId: string; placement: "page" }
  | { role: "inline"; id: string; pageId: string; placement: "inline" }
  | { role: "row"; databaseId: string; hostPageId: string };

export function isPropertyType(value: string): value is PropertyType {
  return PROPERTY_TYPE_SET.has(value);
}

function parseName(value: unknown, message: string): string {
  if (typeof value !== "string" || CONTROL.test(value)) {
    invalid(message);
  }
  const length = codePoints(value);
  if (length < 1 || length > MAX_PROPERTY_NAME) {
    invalid(message);
  }
  return value;
}

function parseDate(value: unknown): string {
  if (typeof value !== "string" || !DATE_PATTERN.test(value)) {
    invalid("Invalid property value");
  }
  const match = DATE_PATTERN.exec(value);
  if (!match) {
    invalid("Invalid property value");
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) {
    invalid("Invalid property value");
  }
  return value;
}

function parseFiniteNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > MAX_NUMBER) {
    invalid("Invalid property value");
  }
  return value;
}

function jsonBytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function storedJson(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined || jsonBytes(json) > MAX_VALUE_JSON_BYTES) {
    invalid("Invalid property value");
  }
  return json;
}

function optionIdOk(options: readonly PublicOption[], id: string): boolean {
  return options.some((option) => option.id === id);
}

export function parseDatabaseCreate(value: unknown): DatabaseCreate {
  const body = plain(value);
  if (!body) {
    invalid("Invalid database");
  }
  if (body.placement !== "page" && body.placement !== "inline") {
    invalid("Invalid placement");
  }
  return { pageId: parseRowId(body.pageId), placement: body.placement };
}

export type RowCreate = {
  title: string;
  templateId: string | null;
};

export function parseRowTitle(value: unknown): string {
  const body = plain(value);
  if (!body || !("title" in body)) {
    invalid("Title is required");
  }
  return parsePageTitle(body.title);
}

export function parseRowCreate(value: unknown): RowCreate {
  const title = parseRowTitle(value);
  const body = plain(value);
  if (!body || !("templateId" in body) || body.templateId === null || body.templateId === undefined) {
    return { title, templateId: null };
  }
  return { title, templateId: parseRowId(body.templateId) };
}

function parseDrafts(type: PropertyType, value: unknown, creating: boolean): OptionDraft[] {
  const rule = propertyRule(type);
  if (rule.options === "none") {
    if (value !== undefined) {
      invalid("Invalid property options");
    }
    return [];
  }
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > MAX_OPTIONS) {
    invalid("Invalid property options");
  }
  return value.map((item) => {
    const body = plain(item);
    if (!body) {
      invalid("Invalid property options");
    }
    const name = parseName(body.name, "Invalid property options");
    let id: string | null = null;
    if ("id" in body && body.id !== undefined && body.id !== null) {
      if (creating) {
        invalid("Invalid property options");
      }
      id = parseRowId(body.id);
    }
    if (rule.options === "status") {
      if (body.group !== "todo" && body.group !== "doing" && body.group !== "done") {
        invalid("Invalid property options");
      }
      return { id, name, group: body.group };
    }
    if ("group" in body && body.group !== undefined) {
      invalid("Invalid property options");
    }
    return { id, name, group: null };
  });
}

function onlyKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      invalid("Invalid property");
    }
  }
}

function rowIdOrInvalid(value: unknown): string {
  if (typeof value !== "string" || !ROW_ID_PATTERN.test(value)) {
    invalid("Invalid property");
  }
  return value;
}

function parseRelationCreate(value: unknown): { targetDatabaseId: string; twoWay: boolean } {
  const body = plain(value);
  if (!body || typeof body.twoWay !== "boolean") {
    invalid("Invalid property");
  }
  onlyKeys(body, ["targetDatabaseId", "twoWay"]);
  return { targetDatabaseId: rowIdOrInvalid(body.targetDatabaseId), twoWay: body.twoWay };
}

function parseRelationPatch(value: unknown): { twoWay: boolean } {
  const body = plain(value);
  if (!body || typeof body.twoWay !== "boolean") {
    invalid("Invalid property");
  }
  onlyKeys(body, ["twoWay"]);
  return { twoWay: body.twoWay };
}

function parseRollupBody(value: unknown): RollupConfig {
  const body = plain(value);
  if (!body || typeof body.fn !== "string" || !ROLLUP_FN_SET.has(body.fn)) {
    invalid("Invalid property");
  }
  onlyKeys(body, ["relationPropertyId", "targetPropertyId", "fn"]);
  const relationPropertyId = rowIdOrInvalid(body.relationPropertyId);
  const fn = body.fn as RollupFn;
  if (fn === "count") {
    if (body.targetPropertyId !== null) {
      invalid("Invalid property");
    }
    return { relationPropertyId, targetPropertyId: null, fn };
  }
  return { relationPropertyId, targetPropertyId: rowIdOrInvalid(body.targetPropertyId), fn };
}

function parseFormulaBody(value: unknown): FormulaConfig {
  const body = plain(value);
  if (!body || typeof body.source !== "string") {
    invalid("Invalid property");
  }
  onlyKeys(body, ["source"]);
  return { source: body.source };
}

export function parsePropertyCreate(value: unknown): PropertyCreate {
  const body = plain(value);
  if (!body || typeof body.type !== "string" || !isPropertyType(body.type)) {
    invalid("Invalid property type");
  }
  const type = body.type;
  const relation = "relation" in body ? body.relation : undefined;
  const rollup = "rollup" in body ? body.rollup : undefined;
  const formula = "formula" in body ? body.formula : undefined;
  const present = [relation, rollup, formula].filter((item) => item !== undefined);
  if (present.length > 1) {
    invalid("Invalid property");
  }
  const options = parseDrafts(type, "options" in body ? body.options : undefined, true);
  const name = parseName(body.name, "Invalid property name");
  if (type === "relation") {
    if (relation === undefined) {
      invalid("Invalid property");
    }
    return { name, type, options, relation: parseRelationCreate(relation), rollup: null, formula: null };
  }
  if (type === "rollup") {
    if (rollup === undefined) {
      invalid("Invalid property");
    }
    return { name, type, options, relation: null, rollup: parseRollupBody(rollup), formula: null };
  }
  if (type === "formula") {
    if (formula === undefined) {
      invalid("Invalid property");
    }
    return { name, type, options, relation: null, rollup: null, formula: parseFormulaBody(formula) };
  }
  if (present.length > 0) {
    invalid("Invalid property");
  }
  return { name, type, options, relation: null, rollup: null, formula: null };
}

export function parsePropertyPatch(type: PropertyType, value: unknown): PropertyPatch {
  const body = plain(value);
  if (!body) {
    invalid("Invalid property");
  }
  const name = "name" in body ? parseName(body.name, "Invalid property name") : null;
  const options = "options" in body ? parseDrafts(type, body.options, false) : null;
  let relation: { twoWay: boolean } | null = null;
  let rollup: RollupConfig | null = null;
  let formula: FormulaConfig | null = null;
  if ("relation" in body) {
    if (type !== "relation") {
      invalid("Invalid property");
    }
    relation = parseRelationPatch(body.relation);
  }
  if ("rollup" in body) {
    if (type !== "rollup") {
      invalid("Invalid property");
    }
    rollup = parseRollupBody(body.rollup);
  }
  if ("formula" in body) {
    if (type !== "formula") {
      invalid("Invalid property");
    }
    formula = parseFormulaBody(body.formula);
  }
  if (name === null && options === null && relation === null && rollup === null && formula === null) {
    invalid("Invalid property");
  }
  return { name, options, relation, rollup, formula };
}

export function parseCellRequest(value: unknown): CellRequest {
  const body = plain(value);
  if (!body || !("value" in body)) {
    invalid("Invalid property value");
  }
  return { propertyId: parseRowId(body.propertyId), value: body.value };
}

export function encodeCell(property: DatabaseProperty, value: unknown): EncodedCell {
  const rule = propertyRule(property.type);
  if (!rule.writable) {
    invalid("Property is read-only");
  }
  if (value === null) {
    return { clear: true, json: null, fileId: null };
  }
  if (property.type === "text" || property.type === "url" || property.type === "email" || property.type === "phone") {
    if (typeof value !== "string") {
      invalid("Invalid property value");
    }
    const text = value.replace(/[\u0000-\u001F\u007F-\u009F]/g, "");
    if (property.type === "text") {
      const length = codePoints(text);
      if (length < 1 || length > MAX_TEXT_VALUE) {
        invalid("Invalid property value");
      }
      return { clear: false, json: storedJson(text), fileId: null };
    }
    if (property.type === "url") {
      if (codePoints(value) > MAX_URL_LENGTH || CONTROL.test(value)) {
        invalid("Invalid property value");
      }
      let parsed: { protocol: string; username: string; password: string };
      try {
        parsed = new URL(value);
      } catch {
        invalid("Invalid property value");
      }
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username !== "" || parsed.password !== "") {
        invalid("Invalid property value");
      }
      return { clear: false, json: storedJson(value), fileId: null };
    }
    if (property.type === "email") {
      if (codePoints(value) > MAX_EMAIL_LENGTH || /\s/.test(value)) {
        invalid("Invalid property value");
      }
      const parts = value.split("@");
      if (parts.length !== 2 || parts[0] === "" || parts[1] === "") {
        invalid("Invalid property value");
      }
      return { clear: false, json: storedJson(value), fileId: null };
    }
    if (codePoints(value) < 1 || codePoints(value) > MAX_PHONE_LENGTH || !PHONE_PATTERN.test(value)) {
      invalid("Invalid property value");
    }
    return { clear: false, json: storedJson(value), fileId: null };
  }
  if (property.type === "number") {
    return { clear: false, json: storedJson(parseFiniteNumber(value)), fileId: null };
  }
  if (property.type === "date") {
    return { clear: false, json: storedJson(parseDate(value)), fileId: null };
  }
  if (property.type === "checkbox") {
    if (typeof value !== "boolean") {
      invalid("Invalid property value");
    }
    return { clear: false, json: storedJson(value), fileId: null };
  }
  if (property.type === "select" || property.type === "status") {
    if (typeof value !== "string" || !optionIdOk(property.options, value)) {
      invalid("Invalid property value");
    }
    return { clear: false, json: storedJson(value), fileId: null };
  }
  if (property.type === "multi_select") {
    if (!Array.isArray(value) || value.length > MAX_OPTIONS) {
      invalid("Invalid property value");
    }
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const item of value) {
      if (typeof item !== "string" || !optionIdOk(property.options, item)) {
        invalid("Invalid property value");
      }
      if (seen.has(item)) {
        continue;
      }
      seen.add(item);
      ids.push(item);
    }
    return { clear: false, json: storedJson(ids), fileId: null };
  }
  if (property.type === "relation") {
    if (!Array.isArray(value) || value.length > MAX_RELATION_LINKS) {
      invalid("Invalid property value");
    }
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const item of value) {
      if (typeof item !== "string" || !ROW_ID_PATTERN.test(item)) {
        invalid("Invalid property value");
      }
      if (seen.has(item)) {
        continue;
      }
      seen.add(item);
      ids.push(item);
    }
    return { clear: false, json: storedJson(ids), fileId: null };
  }
  const fileId = parseRowId(value);
  return { clear: false, json: storedJson({ fileId }), fileId };
}

function filterValue(kind: ValueKind, value: unknown, property: DatabaseProperty): string | number | boolean {
  if (kind === "text") {
    if (typeof value !== "string" || CONTROL.test(value) || codePoints(value) < 1 || codePoints(value) > MAX_TEXT_VALUE) {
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
  const body = plain(value);
  if (!body || typeof body.operator !== "string") {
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
  const body = plain(value);
  if (!body) {
    invalid("Invalid view");
  }
  const propertyId = parseRowId(body.propertyId);
  if (!byId.has(propertyId) || (body.direction !== "asc" && body.direction !== "desc")) {
    invalid("Invalid view");
  }
  return { propertyId, direction: body.direction };
}

function owns(body: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, key);
}

function isFilterGroup(node: FilterNode): node is FilterGroup {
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
  const body = plain(value);
  if (!body || (body.op !== "and" && body.op !== "or") || !Array.isArray(body.items) || body.items.length === 0) {
    invalid("Invalid view");
  }
  counter.n += 1;
  if (counter.n > MAX_FILTER_NODES) {
    invalid("Invalid view");
  }
  const items: FilterNode[] = [];
  for (const item of body.items) {
    const record = plain(item);
    if (!record) {
      invalid("Invalid view");
    }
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

export function parseIdempotencyKey(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  if (!ROW_ID_PATTERN.test(value)) {
    invalid("Invalid idempotency key");
  }
  return value;
}

export function parseViewConfig(value: unknown, properties: readonly DatabaseProperty[]): ViewConfig {
  const body = plain(value);
  if (!body || !Array.isArray(body.filters) || !Array.isArray(body.sorts)) {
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
  if (new TextEncoder().encode(viewJson(config)).length > MAX_VIEW_JSON_BYTES) {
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

function publishFilterTree(tree: FilterGroup): { filters: ViewFilter[]; filter: FilterGroup | null } {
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

export function readPropertyOptions(type: PropertyType, stored: unknown): PublicOption[] {
  const body = plain(stored);
  if (!body || !Array.isArray(body.options)) {
    return [];
  }
  const rule = propertyRule(type);
  if (rule.options === "none") {
    return [];
  }
  const options: PublicOption[] = [];
  const seen = new Set<string>();
  for (const item of body.options) {
    const option = plain(item);
    if (!option || typeof option.id !== "string" || typeof option.name !== "string") {
      return [];
    }
    let id: string;
    try {
      id = parseRowId(option.id);
    } catch (error) {
      if (error instanceof ValidationError) {
        return [];
      }
      throw error;
    }
    if (seen.has(id) || codePoints(option.name) < 1 || codePoints(option.name) > MAX_PROPERTY_NAME) {
      return [];
    }
    seen.add(id);
    if (rule.options === "status") {
      if (option.group !== "todo" && option.group !== "doing" && option.group !== "done") {
        return [];
      }
      options.push({ id, name: option.name, group: option.group });
      continue;
    }
    if ("group" in option && option.group !== undefined) {
      return [];
    }
    options.push({ id, name: option.name });
  }
  return options;
}

function optionPayload(options: readonly PublicOption[]): { id: string; name: string; group?: StatusGroup }[] {
  return options.map((option) => (option.group === undefined ? { id: option.id, name: option.name } : option));
}

export function configJson(options: readonly PublicOption[]): string {
  return JSON.stringify({ options: optionPayload(options) });
}

export function propertyConfigJson(property: {
  options: readonly PublicOption[];
  relation: RelationConfig | null;
  rollup: RollupConfig | null;
  formula: FormulaConfig | null;
}): string {
  const payload: {
    options: { id: string; name: string; group?: StatusGroup }[];
    relation?: RelationConfig;
    rollup?: RollupConfig;
    formula?: FormulaConfig;
  } = { options: optionPayload(property.options) };
  if (property.relation) {
    payload.relation = property.relation;
  }
  if (property.rollup) {
    payload.rollup = property.rollup;
  }
  if (property.formula) {
    payload.formula = property.formula;
  }
  return JSON.stringify(payload);
}

function readRelation(value: unknown): RelationConfig | null {
  const body = plain(value);
  if (!body || typeof body.twoWay !== "boolean" || typeof body.targetDatabaseId !== "string" || !ROW_ID_PATTERN.test(body.targetDatabaseId)) {
    return null;
  }
  const reverse = body.reversePropertyId;
  if (reverse !== null && (typeof reverse !== "string" || !ROW_ID_PATTERN.test(reverse))) {
    return null;
  }
  return { targetDatabaseId: body.targetDatabaseId, twoWay: body.twoWay, reversePropertyId: reverse };
}

function readRollup(value: unknown): RollupConfig | null {
  const body = plain(value);
  if (!body || typeof body.fn !== "string" || !ROLLUP_FN_SET.has(body.fn) || typeof body.relationPropertyId !== "string" || !ROW_ID_PATTERN.test(body.relationPropertyId)) {
    return null;
  }
  const fn = body.fn as RollupFn;
  if (fn === "count") {
    return body.targetPropertyId === null ? { relationPropertyId: body.relationPropertyId, targetPropertyId: null, fn } : null;
  }
  if (typeof body.targetPropertyId !== "string" || !ROW_ID_PATTERN.test(body.targetPropertyId)) {
    return null;
  }
  return { relationPropertyId: body.relationPropertyId, targetPropertyId: body.targetPropertyId, fn };
}

function readFormula(value: unknown): FormulaConfig | null {
  const body = plain(value);
  if (!body || typeof body.source !== "string") {
    return null;
  }
  return { source: body.source };
}

export function readPropertyConfig(
  type: PropertyType,
  stored: unknown,
): { options: PublicOption[]; relation: RelationConfig | null; rollup: RollupConfig | null; formula: FormulaConfig | null } {
  const options = readPropertyOptions(type, stored);
  const body = plain(stored);
  if (!body) {
    return { options, relation: null, rollup: null, formula: null };
  }
  if (type === "relation") {
    return { options, relation: readRelation(body.relation), rollup: null, formula: null };
  }
  if (type === "rollup") {
    return { options, relation: null, rollup: readRollup(body.rollup), formula: null };
  }
  if (type === "formula") {
    return { options, relation: null, rollup: null, formula: readFormula(body.formula) };
  }
  return { options, relation: null, rollup: null, formula: null };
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

function readStoredCell(type: PropertyType, parsed: unknown): CellValue | null {
  if (type === "text" || type === "url" || type === "email" || type === "phone") {
    return typeof parsed === "string" ? { kind: "text", text: parsed } : null;
  }
  if (type === "number") {
    return typeof parsed === "number" && Number.isFinite(parsed) ? { kind: "number", number: parsed } : null;
  }
  if (type === "date") {
    return typeof parsed === "string" ? { kind: "date", date: parsed } : null;
  }
  if (type === "checkbox") {
    return typeof parsed === "boolean" ? { kind: "checkbox", checked: parsed } : null;
  }
  if (type === "select" || type === "status") {
    return typeof parsed === "string" ? { kind: "option", optionId: parsed } : null;
  }
  if (type === "multi_select") {
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
      return null;
    }
    return { kind: "options", optionIds: parsed as string[] };
  }
  if (type === "file") {
    const body = plain(parsed);
    if (!body || typeof body.fileId !== "string") {
      return null;
    }
    return { kind: "file", fileId: body.fileId, name: null };
  }
  if (type === "relation") {
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
      return null;
    }
    return { kind: "relation", pageIds: parsed as string[] };
  }
  return null;
}

export function cellFromJson(type: PropertyType, valueJson: string): CellValue | null {
  try {
    return readStoredCell(type, JSON.parse(valueJson));
  } catch {
    return null;
  }
}

function optionName(property: DatabaseProperty, id: string): string {
  return property.options.find((option) => option.id === id)?.name ?? id;
}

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

function dayOf(row: LoadedRow, property: DatabaseProperty): string | null {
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
    const day = dayOf(row, property);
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
    return { empty: false, kind: "text", text: optionName(property, cell.optionId) };
  }
  if (cell.kind === "options") {
    return { empty: false, kind: "text", text: cell.optionIds.map((id) => optionName(property, id)).join(",") };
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


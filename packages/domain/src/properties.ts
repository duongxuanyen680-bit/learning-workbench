import { hasControlCharacter, codePointLength, readRecord, isRecord } from "./values";
import { invalid, REFUSALS, ValidationError } from "./errors";
import { parseRowId, ROW_ID_PATTERN } from "./ids";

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

export const STATUS_GROUPS = ["todo", "doing", "done"] as const;
type StatusGroup = (typeof STATUS_GROUPS)[number];

export const MAX_PROPERTIES = 40;
export const MAX_OPTIONS = 100;
const MAX_PROPERTY_NAME = 80;

export type ValueKind = "none" | "text" | "number" | "option" | "date" | "boolean";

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

type RelationConfig = {
  targetDatabaseId: string;
  twoWay: boolean;
  reversePropertyId: string | null;
};

export type RollupConfig = {
  relationPropertyId: string;
  targetPropertyId: string | null;
  fn: RollupFn;
};

type FormulaConfig = {
  source: string;
};

export type DatabaseProperty = {
  id: string;
  name: string;
  type: PropertyType;
  options: PublicOption[];
  relation: RelationConfig | null;
  rollup: RollupConfig | null;
  formula: FormulaConfig | null;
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

export function propertyRule(type: PropertyType): PropertyRule {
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

export function isPropertyType(value: string): value is PropertyType {
  return PROPERTY_TYPE_SET.has(value);
}

function parseName(value: unknown, message: string): string {
  if (typeof value !== "string" || hasControlCharacter(value)) {
    invalid(message);
  }
  const length = codePointLength(value);
  if (length < 1 || length > MAX_PROPERTY_NAME) {
    invalid(message);
  }
  return value;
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
    const body = readRecord(item, "Invalid property options");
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
      invalid(REFUSALS.property);
    }
  }
}

function rowIdOrInvalid(value: unknown): string {
  if (typeof value !== "string" || !ROW_ID_PATTERN.test(value)) {
    invalid(REFUSALS.property);
  }
  return value;
}

function parseRelationCreate(value: unknown): { targetDatabaseId: string; twoWay: boolean } {
  const body = readRecord(value, REFUSALS.property);
  if (typeof body.twoWay !== "boolean") {
    invalid(REFUSALS.property);
  }
  onlyKeys(body, ["targetDatabaseId", "twoWay"]);
  return { targetDatabaseId: rowIdOrInvalid(body.targetDatabaseId), twoWay: body.twoWay };
}

function parseRelationPatch(value: unknown): { twoWay: boolean } {
  const body = readRecord(value, REFUSALS.property);
  if (typeof body.twoWay !== "boolean") {
    invalid(REFUSALS.property);
  }
  onlyKeys(body, ["twoWay"]);
  return { twoWay: body.twoWay };
}

function parseRollupBody(value: unknown): RollupConfig {
  const body = readRecord(value, REFUSALS.property);
  if (typeof body.fn !== "string" || !ROLLUP_FN_SET.has(body.fn)) {
    invalid(REFUSALS.property);
  }
  onlyKeys(body, ["relationPropertyId", "targetPropertyId", "fn"]);
  const relationPropertyId = rowIdOrInvalid(body.relationPropertyId);
  const fn = body.fn as RollupFn;
  if (fn === "count") {
    if (body.targetPropertyId !== null) {
      invalid(REFUSALS.property);
    }
    return { relationPropertyId, targetPropertyId: null, fn };
  }
  return { relationPropertyId, targetPropertyId: rowIdOrInvalid(body.targetPropertyId), fn };
}

function parseFormulaBody(value: unknown): FormulaConfig {
  const body = readRecord(value, REFUSALS.property);
  if (typeof body.source !== "string") {
    invalid(REFUSALS.property);
  }
  onlyKeys(body, ["source"]);
  return { source: body.source };
}

export function parsePropertyCreate(value: unknown): PropertyCreate {
  const body = readRecord(value, "Invalid property type");
  if (typeof body.type !== "string" || !isPropertyType(body.type)) {
    invalid("Invalid property type");
  }
  const type = body.type;
  const relation = "relation" in body ? body.relation : undefined;
  const rollup = "rollup" in body ? body.rollup : undefined;
  const formula = "formula" in body ? body.formula : undefined;
  const present = [relation, rollup, formula].filter((item) => item !== undefined);
  if (present.length > 1) {
    invalid(REFUSALS.property);
  }
  const options = parseDrafts(type, "options" in body ? body.options : undefined, true);
  const name = parseName(body.name, "Invalid property name");
  if (type === "relation") {
    if (relation === undefined) {
      invalid(REFUSALS.property);
    }
    return { name, type, options, relation: parseRelationCreate(relation), rollup: null, formula: null };
  }
  if (type === "rollup") {
    if (rollup === undefined) {
      invalid(REFUSALS.property);
    }
    return { name, type, options, relation: null, rollup: parseRollupBody(rollup), formula: null };
  }
  if (type === "formula") {
    if (formula === undefined) {
      invalid(REFUSALS.property);
    }
    return { name, type, options, relation: null, rollup: null, formula: parseFormulaBody(formula) };
  }
  if (present.length > 0) {
    invalid(REFUSALS.property);
  }
  return { name, type, options, relation: null, rollup: null, formula: null };
}

export function parsePropertyPatch(type: PropertyType, value: unknown): PropertyPatch {
  const body = readRecord(value, REFUSALS.property);
  const name = "name" in body ? parseName(body.name, "Invalid property name") : null;
  const options = "options" in body ? parseDrafts(type, body.options, false) : null;
  let relation: { twoWay: boolean } | null = null;
  let rollup: RollupConfig | null = null;
  let formula: FormulaConfig | null = null;
  if ("relation" in body) {
    if (type !== "relation") {
      invalid(REFUSALS.property);
    }
    relation = parseRelationPatch(body.relation);
  }
  if ("rollup" in body) {
    if (type !== "rollup") {
      invalid(REFUSALS.property);
    }
    rollup = parseRollupBody(body.rollup);
  }
  if ("formula" in body) {
    if (type !== "formula") {
      invalid(REFUSALS.property);
    }
    formula = parseFormulaBody(body.formula);
  }
  if (name === null && options === null && relation === null && rollup === null && formula === null) {
    invalid(REFUSALS.property);
  }
  return { name, options, relation, rollup, formula };
}

function readPropertyOptions(type: PropertyType, stored: unknown): PublicOption[] {
  if (!isRecord(stored) || !Array.isArray(stored.options)) {
    return [];
  }
  const rule = propertyRule(type);
  if (rule.options === "none") {
    return [];
  }
  const options: PublicOption[] = [];
  const seen = new Set<string>();
  for (const item of stored.options) {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.name !== "string") {
      return [];
    }
    let id: string;
    try {
      id = parseRowId(item.id);
    } catch (error) {
      if (error instanceof ValidationError) {
        return [];
      }
      throw error;
    }
    if (seen.has(id) || codePointLength(item.name) < 1 || codePointLength(item.name) > MAX_PROPERTY_NAME) {
      return [];
    }
    seen.add(id);
    if (rule.options === "status") {
      if (item.group !== "todo" && item.group !== "doing" && item.group !== "done") {
        return [];
      }
      options.push({ id, name: item.name, group: item.group });
      continue;
    }
    if ("group" in item && item.group !== undefined) {
      return [];
    }
    options.push({ id, name: item.name });
  }
  return options;
}

function optionPayload(options: readonly PublicOption[]): { id: string; name: string; group?: StatusGroup }[] {
  return options.map((option) => (option.group === undefined ? { id: option.id, name: option.name } : option));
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
  if (!isRecord(value) || typeof value.twoWay !== "boolean" || typeof value.targetDatabaseId !== "string" || !ROW_ID_PATTERN.test(value.targetDatabaseId)) {
    return null;
  }
  const reverse = value.reversePropertyId;
  if (reverse !== null && (typeof reverse !== "string" || !ROW_ID_PATTERN.test(reverse))) {
    return null;
  }
  return { targetDatabaseId: value.targetDatabaseId, twoWay: value.twoWay, reversePropertyId: reverse };
}

function readRollup(value: unknown): RollupConfig | null {
  if (!isRecord(value) || typeof value.fn !== "string" || !ROLLUP_FN_SET.has(value.fn) || typeof value.relationPropertyId !== "string" || !ROW_ID_PATTERN.test(value.relationPropertyId)) {
    return null;
  }
  const fn = value.fn as RollupFn;
  if (fn === "count") {
    return value.targetPropertyId === null ? { relationPropertyId: value.relationPropertyId, targetPropertyId: null, fn } : null;
  }
  if (typeof value.targetPropertyId !== "string" || !ROW_ID_PATTERN.test(value.targetPropertyId)) {
    return null;
  }
  return { relationPropertyId: value.relationPropertyId, targetPropertyId: value.targetPropertyId, fn };
}

function readFormula(value: unknown): FormulaConfig | null {
  if (!isRecord(value) || typeof value.source !== "string") {
    return null;
  }
  return { source: value.source };
}

export function readPropertyConfig(
  type: PropertyType,
  stored: unknown,
): { options: PublicOption[]; relation: RelationConfig | null; rollup: RollupConfig | null; formula: FormulaConfig | null } {
  const options = readPropertyOptions(type, stored);
  if (!isRecord(stored)) {
    return { options, relation: null, rollup: null, formula: null };
  }
  if (type === "relation") {
    return { options, relation: readRelation(stored.relation), rollup: null, formula: null };
  }
  if (type === "rollup") {
    return { options, relation: null, rollup: readRollup(stored.rollup), formula: null };
  }
  if (type === "formula") {
    return { options, relation: null, rollup: null, formula: readFormula(stored.formula) };
  }
  return { options, relation: null, rollup: null, formula: null };
}

export function propertyOption(property: DatabaseProperty, id: unknown): PublicOption | undefined {
  return property.options.find((option) => option.id === id);
}

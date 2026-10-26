import { ValidationError, parsePageTitle } from "./index";
import type { DatabaseProperty, PublicCell } from "./databases";
import { encodeCell } from "./databases";

declare const TextEncoder: {
  new (): { encode(input?: string): Uint8Array };
};

export const MAX_IMPORT_TEXT_BYTES = 1_000_000;
export const MAX_CSV_ROWS = 1000;
export const MAX_CSV_COLUMNS = 40;
export const CSV_EXPORT_NOTE =
  "关联、汇总、公式、创建时间、编辑时间和文件列是计算结果。导入不写回这些列，列名保持不变，导回后由源列重算。";

const IGNORED_TYPES = new Set(["relation", "rollup", "formula", "created_time", "edited_time", "file"]);

// A leading apostrophe is added only while the remainder is still dangerous, so "'=x" and "'-3" round-trip.
const FORMULA_TRIGGERS = new Set(["=", "+", "@", "\t", "\r"]);
const ORDINARY_NUMBER = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/;

export type CsvPlannedCell = {
  propertyId: string;
  clear: boolean;
  json: string | null;
};

export type CsvPlannedRow = {
  title: string;
  cells: CsvPlannedCell[];
};

type CsvColumn =
  | { kind: "title" }
  | { kind: "ignore" }
  | { kind: "value"; property: DatabaseProperty };

export function csvColumnNames(properties: readonly { name: string }[]): string[] {
  const used = new Set<string>(["标题"]);
  const names = ["标题"];
  for (const property of properties) {
    let name = property.name;
    if (used.has(name)) {
      let suffix = 2;
      while (used.has(`${property.name}_${suffix}`)) {
        suffix += 1;
      }
      name = `${property.name}_${suffix}`;
    }
    used.add(name);
    names.push(name);
  }
  return names;
}

export function databaseToCsv(
  properties: readonly DatabaseProperty[],
  rows: readonly { title: string; cells: Record<string, PublicCell | null> }[],
): string {
  const table: string[][] = [csvColumnNames(properties)];
  for (const row of rows) {
    const fields = [row.title];
    for (const property of properties) {
      fields.push(displayCell(property, row.cells[property.id] ?? null));
    }
    table.push(fields);
  }
  return rowsToCsv(table);
}

export function planCsvImport(text: string, properties: readonly DatabaseProperty[]): CsvPlannedRow[] {
  const parsed = parseCsv(text);
  const header = parsed[0];
  if (!header) {
    throw new ValidationError("CSV line 1: missing header");
  }
  if (header.length > MAX_CSV_COLUMNS) {
    throw new ValidationError("Too many columns");
  }
  const data = parsed.slice(1);
  if (data.length > MAX_CSV_ROWS) {
    throw new ValidationError("Too many rows");
  }
  const columns = columnsFor(header, properties);
  const planned: CsvPlannedRow[] = [];
  for (const record of data) {
    if (record.length > header.length) {
      throw new ValidationError("Unknown column");
    }
    const fields = record.slice();
    while (fields.length < header.length) {
      fields.push("");
    }
    let title = "";
    const cells: CsvPlannedCell[] = [];
    for (let index = 0; index < columns.length; index += 1) {
      const column = columns[index];
      const raw = fields[index] ?? "";
      if (!column || column.kind === "title") {
        if (column?.kind === "title") {
          title = raw;
        }
        continue;
      }
      if (column.kind === "ignore") {
        continue;
      }
      const cell = plannedCell(column.property, raw);
      if (cell) {
        cells.push(cell);
      }
    }
    planned.push({ title: parsePageTitle(title), cells });
  }
  return planned;
}

export function importTextByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function columnsFor(header: readonly string[], properties: readonly DatabaseProperty[]): CsvColumn[] {
  const names = csvColumnNames(properties);
  const byName = new Map<string, DatabaseProperty>();
  for (let index = 0; index < properties.length; index += 1) {
    const name = names[index + 1];
    const property = properties[index];
    if (name !== undefined && property) {
      byName.set(name, property);
    }
  }
  const seen = new Set<string>();
  const columns: CsvColumn[] = [];
  for (const name of header) {
    if (seen.has(name)) {
      throw new ValidationError("Duplicate column");
    }
    seen.add(name);
    if (name === "标题") {
      columns.push({ kind: "title" });
      continue;
    }
    const property = byName.get(name);
    if (!property) {
      throw new ValidationError("Unknown column");
    }
    columns.push(IGNORED_TYPES.has(property.type) ? { kind: "ignore" } : { kind: "value", property });
  }
  return columns;
}

function plannedCell(property: DatabaseProperty, raw: string): CsvPlannedCell | null {
  const value = cellInput(property, raw);
  if (value === null) {
    return { propertyId: property.id, clear: true, json: null };
  }
  const encoded = encodeCell(property, value);
  return { propertyId: property.id, clear: encoded.clear, json: encoded.json };
}

function cellInput(property: DatabaseProperty, raw: string): unknown {
  if (property.type === "checkbox") {
    if (raw === "" || raw === "false") {
      return false;
    }
    if (raw === "true") {
      return true;
    }
    throw new ValidationError("Invalid property value");
  }
  if (raw === "") {
    return null;
  }
  if (property.type === "number") {
    if (!ORDINARY_NUMBER.test(raw)) {
      throw new ValidationError("Invalid property value");
    }
    return Number(raw);
  }
  if (property.type === "select" || property.type === "status") {
    const option = property.options.find((item) => item.name === raw);
    if (!option) {
      throw new ValidationError("Invalid property value");
    }
    return option.id;
  }
  if (property.type === "multi_select") {
    const ids: string[] = [];
    for (const name of raw.split("; ")) {
      if (name === "") {
        continue;
      }
      const option = property.options.find((item) => item.name === name);
      if (!option) {
        throw new ValidationError("Invalid property value");
      }
      ids.push(option.id);
    }
    return ids;
  }
  return raw;
}

function displayCell(property: DatabaseProperty, value: PublicCell | null): string {
  if (property.type === "checkbox") {
    return value === true ? "true" : "false";
  }
  if (value === null) {
    return "";
  }
  if (property.type === "select" || property.type === "status") {
    if (typeof value !== "string") {
      return "";
    }
    return property.options.find((item) => item.id === value)?.name ?? "";
  }
  if (property.type === "multi_select") {
    if (!Array.isArray(value)) {
      return "";
    }
    const names: string[] = [];
    for (const item of value) {
      if (typeof item !== "string") {
        continue;
      }
      const name = property.options.find((option) => option.id === item)?.name;
      if (name !== undefined) {
        names.push(name);
      }
    }
    return names.join("; ");
  }
  if (property.type === "relation") {
    if (!Array.isArray(value)) {
      return "";
    }
    const titles: string[] = [];
    for (const item of value) {
      if (typeof item === "object" && item !== null && "title" in item && typeof item.title === "string") {
        titles.push(item.title);
      }
    }
    return titles.join("; ");
  }
  if (property.type === "file") {
    if (typeof value === "object" && value !== null && "name" in value && typeof value.name === "string") {
      return value.name;
    }
    return "";
  }
  if (property.type === "formula" || property.type === "rollup") {
    if (typeof value === "number" || typeof value === "string" || typeof value === "boolean") {
      return scalarText(value);
    }
    return "";
  }
  if (typeof value === "number" || typeof value === "string" || typeof value === "boolean") {
    return scalarText(value);
  }
  return "";
}

function scalarText(value: number | string | boolean): string {
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    return String(value);
  }
  return value;
}

function isDangerous(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  const first = value.charAt(0);
  if (first === "-") {
    return !ORDINARY_NUMBER.test(value);
  }
  return FORMULA_TRIGGERS.has(first);
}

function needsPrefix(value: string): boolean {
  let index = 0;
  while (index < value.length && value.charAt(index) === "'") {
    index += 1;
  }
  return isDangerous(value.slice(index));
}

function unescapeCell(value: string): string {
  if (value.startsWith("'") && needsPrefix(value.slice(1))) {
    return value.slice(1);
  }
  return value;
}

function isLineBreak(char: string): boolean {
  return char === "\n" || char === "\r";
}

function fail(line: number, detail: string): never {
  throw new ValidationError(`CSV line ${line}: ${detail}`);
}

function parseCsv(text: string): string[][] {
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let fieldStarted = false;
  let fieldClosed = false;
  let inQuotes = false;
  let quoteStartLine = 1;
  let line = 1;

  const pushField = (): void => {
    row.push(unescapeCell(field));
    field = "";
    fieldStarted = false;
    fieldClosed = false;
  };

  const pushRow = (): void => {
    pushField();
    rows.push(row);
    row = [];
  };

  let index = 0;
  while (index < text.length) {
    const char = text.charAt(index);
    if (inQuotes) {
      if (char === '"') {
        if (text.charAt(index + 1) === '"') {
          field += '"';
          index += 2;
          continue;
        }
        inQuotes = false;
        fieldClosed = true;
        index += 1;
        continue;
      }
      field += char;
      if (char === "\n") {
        line += 1;
      }
      index += 1;
      continue;
    }
    if (fieldClosed) {
      if (char === ",") {
        pushField();
        index += 1;
        continue;
      }
      if (isLineBreak(char)) {
        if (char === "\r" && text.charAt(index + 1) === "\n") {
          index += 2;
        } else {
          index += 1;
        }
        line += 1;
        pushRow();
        continue;
      }
      fail(line, "unexpected character after closing quote");
    }
    if (char === ",") {
      pushField();
      index += 1;
      continue;
    }
    if (isLineBreak(char)) {
      if (char === "\r" && text.charAt(index + 1) === "\n") {
        index += 2;
      } else {
        index += 1;
      }
      line += 1;
      pushRow();
      continue;
    }
    if (char === '"') {
      if (!fieldStarted) {
        inQuotes = true;
        fieldStarted = true;
        quoteStartLine = line;
        index += 1;
        continue;
      }
      fail(line, "unexpected quote");
    }
    field += char;
    fieldStarted = true;
    index += 1;
  }
  if (inQuotes) {
    fail(quoteStartLine, "unclosed quote");
  }
  if (fieldStarted || fieldClosed || row.length > 0) {
    pushRow();
  }
  return rows;
}

function needsQuoting(value: string): boolean {
  return value.includes(",") || value.includes('"') || value.includes("\r") || value.includes("\n");
}

function stringifyCell(value: string): string {
  const escaped = needsPrefix(value) ? `'${value}` : value;
  if (needsQuoting(escaped)) {
    return `"${escaped.replaceAll('"', '""')}"`;
  }
  return escaped;
}

function rowsToCsv(table: readonly (readonly string[])[]): string {
  if (table.length === 0) {
    return "";
  }
  return `${table.map((row) => row.map((cell) => stringifyCell(cell)).join(",")).join("\r\n")}\r\n`;
}

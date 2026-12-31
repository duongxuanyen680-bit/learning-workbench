import { isCalendarDate } from "./dates";
import { invalid } from "./errors";
import { utf8ByteLength, readRecord, codePointLength, hasControlCharacter, isRecord } from "./values";
import { propertyRule, MAX_OPTIONS, type PublicOption, type DatabaseProperty, type PropertyType } from "./properties";
import { parseRowId, ROW_ID_PATTERN } from "./ids";

declare const URL: {
  new (url: string): { protocol: string; username: string; password: string };
};

export const MAX_TEXT_VALUE = 2000;
const MAX_URL_LENGTH = 2000;
const MAX_EMAIL_LENGTH = 200;
const MAX_PHONE_LENGTH = 40;
const MAX_NUMBER = 1e15;
const MAX_VALUE_JSON_BYTES = 8192;
export const MAX_RELATION_LINKS = 100;

const PHONE_PATTERN = /^[0-9+\-() ]+$/;

export type RelationLink = {
  pageId: string;
  title: string;
};

type FormulaErrorCode = "type" | "divide" | "cycle" | "missing" | "syntax";

export type CellRequest = {
  propertyId: string;
  value: unknown;
};

type EncodedCell = {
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

export type CellValue =
  | { kind: "text"; text: string }
  | { kind: "number"; number: number }
  | { kind: "option"; optionId: string }
  | { kind: "options"; optionIds: string[] }
  | { kind: "date"; date: string }
  | { kind: "checkbox"; checked: boolean }
  | { kind: "file"; fileId: string; name: string | null }
  | { kind: "relation"; pageIds: string[] };

export function parseDate(value: unknown): string {
  if (!isCalendarDate(value)) {
    invalid("Invalid property value");
  }
  return value;
}

export function parseFiniteNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > MAX_NUMBER) {
    invalid("Invalid property value");
  }
  return value;
}

function limitedJson(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined || utf8ByteLength(json) > MAX_VALUE_JSON_BYTES) {
    invalid("Invalid property value");
  }
  return json;
}

export function optionIdOk(options: readonly PublicOption[], id: string): boolean {
  return options.some((option) => option.id === id);
}

export function parseCellRequest(value: unknown): CellRequest {
  const body = readRecord(value, "Invalid property value");
  if (!("value" in body)) {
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
      const length = codePointLength(text);
      if (length < 1 || length > MAX_TEXT_VALUE) {
        invalid("Invalid property value");
      }
      return { clear: false, json: limitedJson(text), fileId: null };
    }
    if (property.type === "url") {
      if (codePointLength(value) > MAX_URL_LENGTH || hasControlCharacter(value)) {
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
      return { clear: false, json: limitedJson(value), fileId: null };
    }
    if (property.type === "email") {
      if (codePointLength(value) > MAX_EMAIL_LENGTH || /\s/.test(value)) {
        invalid("Invalid property value");
      }
      const parts = value.split("@");
      if (parts.length !== 2 || parts[0] === "" || parts[1] === "") {
        invalid("Invalid property value");
      }
      return { clear: false, json: limitedJson(value), fileId: null };
    }
    if (codePointLength(value) < 1 || codePointLength(value) > MAX_PHONE_LENGTH || !PHONE_PATTERN.test(value)) {
      invalid("Invalid property value");
    }
    return { clear: false, json: limitedJson(value), fileId: null };
  }
  if (property.type === "number") {
    return { clear: false, json: limitedJson(parseFiniteNumber(value)), fileId: null };
  }
  if (property.type === "date") {
    return { clear: false, json: limitedJson(parseDate(value)), fileId: null };
  }
  if (property.type === "checkbox") {
    if (typeof value !== "boolean") {
      invalid("Invalid property value");
    }
    return { clear: false, json: limitedJson(value), fileId: null };
  }
  if (property.type === "select" || property.type === "status") {
    if (typeof value !== "string" || !optionIdOk(property.options, value)) {
      invalid("Invalid property value");
    }
    return { clear: false, json: limitedJson(value), fileId: null };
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
    return { clear: false, json: limitedJson(ids), fileId: null };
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
    return { clear: false, json: limitedJson(ids), fileId: null };
  }
  const fileId = parseRowId(value);
  return { clear: false, json: limitedJson({ fileId }), fileId };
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
    if (!isRecord(parsed) || typeof parsed.fileId !== "string") {
      return null;
    }
    return { kind: "file", fileId: parsed.fileId, name: null };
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

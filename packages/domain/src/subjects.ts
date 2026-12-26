import { ValidationError } from "./errors";
import type { TaipeiDate } from "./review";

export const SUBJECT_COLOR_KEYS = ["brown", "red", "orange", "yellow", "green", "blue"] as const;
export type SubjectColorKey = (typeof SUBJECT_COLOR_KEYS)[number];
export const MANUAL_SWATCHES = [...SUBJECT_COLOR_KEYS, "gray"] as const;
export type ManualSwatch = (typeof MANUAL_SWATCHES)[number];

export type SubjectPaint =
  | { mode: "auto"; swatch: SubjectColorKey }
  | { mode: "manual"; swatch: ManualSwatch }
  | { mode: "default" };

export type SubjectName = { name: string; nameKey: string };

export type StoredSubject = {
  id: string;
  name: string;
  colorSeq: number;
  color: string | null;
  itemCount: number;
};

export type SubjectList = {
  subjects: StoredSubject[];
  uncategorizedCount: number;
};

export type SubjectPublic = {
  id: string;
  name: string;
  colorSeq: number;
  paint: SubjectPaint;
  itemCount: number;
};

export type SubjectPublicList = {
  subjects: SubjectPublic[];
  uncategorizedCount: number;
};

export type SubjectPatch = {
  name?: SubjectName;
  color?: string | null;
};

export type SubjectDeleteResult = { movedCount: number } | { itemCount: number };

export type GoalValue = { kind: "unset" } | { kind: "set"; name: string; on: TaipeiDate };

export type GoalRecord = { name: string; on: string };

const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const NAME_LIMIT = 40;

export function isManualSwatch(value: string): value is ManualSwatch {
  return MANUAL_SWATCHES.some((key) => key === value);
}

function readObject(value: unknown, message: string, code: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError(message, code);
  }
  const record: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    record[key] = Reflect.get(value, key);
  }
  return record;
}

export function swatchFor(seq: number, stored: string | null): SubjectPaint {
  if (stored === null) {
    const swatch = SUBJECT_COLOR_KEYS[((seq % 6) + 6) % 6];
    if (swatch === undefined) {
      throw new ValidationError("Color is invalid", "color_invalid");
    }
    return { mode: "auto", swatch };
  }
  if (isManualSwatch(stored)) {
    return { mode: "manual", swatch: stored };
  }
  return { mode: "default" };
}

export function nameOf(input: string): SubjectName {
  const name = input.trim();
  if (name === "") {
    throw new ValidationError("Name is required", "name_required");
  }
  const normalized = name.normalize("NFKC");
  if (CONTROL.test(normalized)) {
    throw new ValidationError("Name has control characters", "name_invalid_chars");
  }
  if (Array.from(normalized).length > NAME_LIMIT) {
    throw new ValidationError("Name is too long", "name_too_long");
  }
  return { name, nameKey: name.replaceAll("\u3000", " ").normalize("NFKC").toLowerCase() };
}

export function isUncategorized(id: string | null, known: ReadonlySet<string>): boolean {
  return id === null || id === "" || !known.has(id);
}

function goalDate(value: string): TaipeiDate {
  const match = DATE.exec(value);
  if (!match) {
    throw new ValidationError("Goal date is invalid", "goal_date_invalid");
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  const utc = Date.UTC(year, month - 1, date);
  const check = new Date(utc);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== date) {
    throw new ValidationError("Goal date is invalid", "goal_date_invalid");
  }
  return value as TaipeiDate;
}

export function parseGoal(value: unknown): GoalValue {
  const body = readObject(value, "Goal needs both fields", "goal_incomplete");
  if (!("goal_name" in body) || !("goal_on" in body)) {
    throw new ValidationError("Goal needs both fields", "goal_incomplete");
  }
  if (Object.keys(body).some((key) => key !== "goal_name" && key !== "goal_on")) {
    throw new ValidationError("Goal needs both fields", "goal_incomplete");
  }
  if (typeof body.goal_name !== "string" || typeof body.goal_on !== "string") {
    throw new ValidationError("Goal needs both fields", "goal_incomplete");
  }
  const trimmed = body.goal_name.trim();
  if (trimmed === "" && body.goal_on === "") {
    return { kind: "unset" };
  }
  if (trimmed === "" || body.goal_on === "") {
    throw new ValidationError("Goal needs both fields", "goal_incomplete");
  }
  const on = goalDate(body.goal_on);
  const named = nameOf(body.goal_name);
  return { kind: "set", name: named.name, on };
}

export function parseSubjectCreate(value: unknown): SubjectName {
  const body = readObject(value, "Name is required", "name_required");
  if (Object.keys(body).length !== 1 || typeof body.name !== "string") {
    throw new ValidationError("Name is required", "name_required");
  }
  return nameOf(body.name);
}

export function parseSubjectPatch(value: unknown): SubjectPatch {
  const body = readObject(value, "Invalid subject", "VALIDATION_ERROR");
  const keys = Object.keys(body);
  if (keys.length === 0 || keys.some((key) => key !== "name" && key !== "color")) {
    throw new ValidationError("Invalid subject");
  }
  const patch: SubjectPatch = {};
  if ("name" in body) {
    if (typeof body.name !== "string") {
      throw new ValidationError("Name is required", "name_required");
    }
    patch.name = nameOf(body.name);
  }
  if ("color" in body) {
    if (body.color === null) {
      patch.color = null;
    } else if (typeof body.color === "string" && isManualSwatch(body.color)) {
      patch.color = body.color;
    } else {
      throw new ValidationError("Color is invalid", "color_invalid");
    }
  }
  return patch;
}

export function presentSubject(row: StoredSubject): SubjectPublic {
  return {
    id: row.id,
    name: row.name,
    colorSeq: row.colorSeq,
    paint: swatchFor(row.colorSeq, row.color),
    itemCount: row.itemCount,
  };
}

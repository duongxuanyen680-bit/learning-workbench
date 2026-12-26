declare const userIdBrand: unique symbol;
declare const moduleIdBrand: unique symbol;

export type UserId = string & { readonly [userIdBrand]: true };
export type ModuleId = string & { readonly [moduleIdBrand]: true };

const USER_ID_PATTERN = /^usr_[a-z0-9_]{1,32}$/;
const MODULE_ID_PATTERN = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;
export const ROW_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

export const MAX_RECORD_JSON_BYTES = 32768;
export const MAX_PAGE_TITLE_LENGTH = 2000;
export const MAX_PAGE_ICON_LENGTH = 32;

export function asUserId(value: string): UserId {
  if (!USER_ID_PATTERN.test(value)) {
    throw new Error("Invalid user id");
  }
  return value as UserId;
}

export function asModuleId(value: string): ModuleId {
  if (!MODULE_ID_PATTERN.test(value)) {
    throw new Error("Invalid module id");
  }
  return value as ModuleId;
}

export const DEFAULT_USER_ID = asUserId("usr_default");

export class ModuleDisabledError extends Error {
  readonly code = "MODULE_DISABLED";

  constructor() {
    super("Module is disabled");
    this.name = "ModuleDisabledError";
  }
}

export class ValidationError extends Error {
  readonly code: string;

  constructor(message: string, code = "VALIDATION_ERROR") {
    super(message);
    this.name = "ValidationError";
    this.code = code;
  }
}

export class ConflictError extends Error {
  readonly code = "CONFLICT";

  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

export function plainObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

export function codePointLength(value: string): number {
  return Array.from(value).length;
}

export function parseRowId(value: unknown): string {
  if (typeof value !== "string" || !ROW_ID_PATTERN.test(value)) {
    throw new ValidationError("Invalid id");
  }
  return value;
}

export function parsePageTitle(value: unknown): string {
  if (typeof value !== "string") {
    throw new ValidationError("Title must be a string");
  }
  if (codePointLength(value) > MAX_PAGE_TITLE_LENGTH) {
    throw new ValidationError("Title is too long");
  }
  return value;
}

export function parsePageIcon(value: unknown): string | null {
  if (value === null || value === "") {
    return null;
  }
  if (typeof value !== "string") {
    throw new ValidationError("Icon must be a string");
  }
  if (codePointLength(value) > MAX_PAGE_ICON_LENGTH) {
    throw new ValidationError("Icon is too long");
  }
  return value;
}

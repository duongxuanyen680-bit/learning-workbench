import { ValidationError } from "./errors";

declare const userIdBrand: unique symbol;
declare const moduleIdBrand: unique symbol;

export type UserId = string & { readonly [userIdBrand]: true };
export type ModuleId = string & { readonly [moduleIdBrand]: true };

const USER_ID_PATTERN = /^usr_[a-z0-9_]{1,32}$/;
const MODULE_ID_PATTERN = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;
export const ROW_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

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

export function parseRowId(value: unknown): string {
  if (typeof value !== "string" || !ROW_ID_PATTERN.test(value)) {
    throw new ValidationError("Invalid id");
  }
  return value;
}

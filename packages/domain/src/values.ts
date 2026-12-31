import { ValidationError } from "./errors";

declare const TextEncoder: {
  new (): { encode(value: string): Uint8Array };
};

/** 单条 JSON 记录（模块记录、一个块、一次接口请求体）的字节上限。 */
export const MAX_RECORD_JSON_BYTES = 32768;

const CONTROL_CHARACTER = /[\u0000-\u001F\u007F-\u009F]/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readRecord(value: unknown, message: string, code?: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new ValidationError(message, code);
  }
  return value;
}

/** 按 Unicode 码点计数，表情等代理对算一个字。 */
export function codePointLength(value: string): number {
  return Array.from(value).length;
}

export function encodeUtf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

export function utf8ByteLength(value: string): number {
  return encodeUtf8(value).byteLength;
}

export function hasControlCharacter(value: string): boolean {
  return CONTROL_CHARACTER.test(value);
}

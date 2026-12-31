import { MAX_PAGE_SIZE, ROW_ID_PATTERN, ValidationError, type CursorPage, type ListQuery } from "@workbench/domain";
import type { Row } from "./rows";

/** 最长的游标由 80 字符父级、256 字符排序键、80 字符 id 和两个分隔符组成，编码后 558 字符。 */
const MAX_CURSOR = 768;

/** 游标字段的格式。 */
export const CURSOR_ID = ROW_ID_PATTERN;
export const CURSOR_SORT_KEY = /^[0-9A-Za-z]+$/;
/** 毫秒时间戳，位数限制在安全整数以内。 */
export const CURSOR_TIME = /^(0|[1-9][0-9]{0,14})$/;
/** 父级为空表示顶层。 */
export const CURSOR_PARENT = new RegExp(`^$|${ROW_ID_PATTERN.source}`);

export function encodeCursor(...fields: readonly (string | number)[]): string {
  const bytes = new TextEncoder().encode(fields.join("\n"));
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decodeCursor(cursor: unknown, formats: readonly RegExp[]): string[] {
  if (typeof cursor !== "string" || cursor.length > MAX_CURSOR || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new ValidationError("Invalid cursor");
  }
  let binary: string;
  try {
    binary = atob(cursor.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (cursor.length % 4)) % 4));
  } catch {
    throw new ValidationError("Invalid cursor");
  }
  const fields = new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0))).split("\n");
  if (fields.length !== formats.length || fields.some((field, index) => !formats[index]!.test(field))) {
    throw new ValidationError("Invalid cursor");
  }
  return fields;
}

/** 读取分页参数。formats 是游标各字段的格式，顺序与 encodeCursor 的参数一致；从头开始时 start 为 null。 */
export function resolvePage<const Formats extends readonly RegExp[]>(
  query: ListQuery | undefined,
  ...formats: Formats
): { pageSize: number; start: { [Index in keyof Formats]: string } | null } {
  const pageSize = query?.pageSize ?? MAX_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    throw new ValidationError(`pageSize must be an integer from 1 to ${MAX_PAGE_SIZE}`);
  }
  const cursor = query?.cursor ?? null;
  return {
    pageSize,
    start: cursor === null || cursor === "" ? null : (decodeCursor(cursor, formats) as { [Index in keyof Formats]: string }),
  };
}

/** 查询时多取一行；多出来的那行说明还有下一页，游标取自本页最后一行。 */
export function pageOf<T>(
  rows: readonly Row[], pageSize: number, read: (row: Row) => T, cursorOf: (row: Row) => string,
): CursorPage<T> {
  const kept = rows.slice(0, pageSize);
  const last = kept.at(-1);
  return { items: kept.map(read), nextCursor: rows.length > pageSize && last ? cursorOf(last) : null };
}

import { MAX_PAGE_SIZE, ValidationError, type CursorPage, type ListQuery } from "@workbench/domain";

export type Row = Record<string, unknown>;

export type PageRequest = {
  pageSize: number;
  cursor: string | null;
};

export const BIND_CHUNK = 80;

export function encodeCursor(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function decodeCursor(cursor: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new ValidationError("Invalid cursor");
  }
  const padded = cursor.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (cursor.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new ValidationError("Invalid cursor");
  }
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function resolvePage(query: ListQuery | undefined, maxCursor = 256): PageRequest {
  const pageSize = query?.pageSize ?? MAX_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    throw new ValidationError(`pageSize must be an integer from 1 to ${MAX_PAGE_SIZE}`);
  }
  const cursor = query?.cursor ?? null;
  if (cursor === null || cursor === "") {
    return { pageSize, cursor: null };
  }
  if (typeof cursor !== "string" || cursor.length > maxCursor) {
    throw new ValidationError("Invalid cursor");
  }
  return { pageSize, cursor: decodeCursor(cursor) };
}

export function asText(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Unexpected text column");
  }
  return value;
}

export function asInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error("Unexpected integer column");
  }
  return value;
}

export function takenRows<T>(rows: T[], pageSize: number): { kept: T[]; hasMore: boolean } {
  const hasMore = rows.length > pageSize;
  return { kept: hasMore ? rows.slice(0, pageSize) : rows, hasMore };
}

export function slicePage<T>(rows: T[], pageSize: number, cursorOf: (row: T) => string): CursorPage<T> {
  const { kept, hasMore } = takenRows(rows, pageSize);
  const last = kept[kept.length - 1];
  return {
    items: kept,
    nextCursor: hasMore && last !== undefined ? cursorOf(last) : null,
  };
}

export function chunks<T>(items: readonly T[], size = BIND_CHUNK): T[][] {
  const groups: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    groups.push(items.slice(index, index + size));
  }
  return groups;
}

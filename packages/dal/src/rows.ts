/** 一行查询结果。列值未经校验，用下面的函数读取。 */
export type Row = Record<string, unknown>;export function asText(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Unexpected text column");
  }
  return value;
}

export function asTextOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : asText(value);
}

export function asInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error("Unexpected integer column");
  }
  return value;
}

export function asIsoTime(value: unknown): string {
  return new Date(asInt(value)).toISOString();
}

export function parseJson(value: unknown): unknown {
  return JSON.parse(asText(value));
}

export function parseIdList(value: unknown): string[] {
  if (typeof value !== "string") {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

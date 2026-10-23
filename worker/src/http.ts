import {
  ConflictError,
  MAX_PAGE_SIZE,
  MAX_RECORD_JSON_BYTES,
  ModuleDisabledError,
  parseRowId,
  ValidationError,
  type ApiErrorBody,
} from "@workbench/domain";

export function jsonError(status: number, code: string, message: string): Response {
  const body: ApiErrorBody = { error: { code, message } };
  return Response.json(body, { status });
}

export function mapError(error: unknown): Response {
  if (error instanceof ModuleDisabledError) {
    return jsonError(403, error.code, error.message);
  }
  if (error instanceof ValidationError) {
    return jsonError(400, error.code, error.message);
  }
  if (error instanceof ConflictError) {
    return jsonError(409, error.code, error.message);
  }
  console.error(error instanceof Error ? (error.stack ?? error.message) : "unknown error");
  return jsonError(500, "INTERNAL", "Internal error");
}

export function parsePathId(value: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw new ValidationError("Invalid id");
  }
  return parseRowId(decoded);
}

export function pageSizeOf(url: URL): number | undefined {
  const raw = url.searchParams.get("pageSize");
  if (raw === null) {
    return undefined;
  }
  if (!/^[0-9]+$/.test(raw)) {
    throw new ValidationError(`pageSize must be an integer from 1 to ${MAX_PAGE_SIZE}`);
  }
  return Number(raw);
}

async function readText(request: Request): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > MAX_RECORD_JSON_BYTES) {
    throw new ValidationError("Record JSON is too large");
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_RECORD_JSON_BYTES) {
    throw new ValidationError("Record JSON is too large");
  }
  return text;
}

export async function readJson(request: Request): Promise<unknown> {
  const text = await readText(request);
  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError("Record body must be JSON");
  }
}

export async function readJsonOrEmpty(request: Request): Promise<unknown> {
  const text = await readText(request);
  if (text === "") {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError("Record body must be JSON");
  }
}

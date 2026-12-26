import {
  ConflictError,
  MAX_PAGE_SIZE,
  MAX_RECORD_JSON_BYTES,
  ModuleDisabledError,
  fileDisposition,
  parseRowId,
  ValidationError,
  type ApiErrorBody,
} from "@workbench/domain";

export function jsonError(status: number, code: string, message: string): Response {
  const body: ApiErrorBody = { error: { code, message } };
  return Response.json(body, { status });
}

export function missing(): Response {
  return jsonError(404, "NOT_FOUND", "Not found");
}

export function listQuery(url: URL): { cursor: string | null; pageSize: number | undefined } {
  return {
    cursor: url.searchParams.get("cursor"),
    pageSize: pageSizeOf(url),
  };
}

export function contentDisposition(contentType: string, name: string): string {
  let cleaned = "";
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0;
    if (code !== 0x0d && code !== 0x0a && code !== 0x22) {
      cleaned += char;
    }
  }
  const encoded = encodeURIComponent(cleaned).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${fileDisposition(contentType)}; filename*=UTF-8''${encoded}`;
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

export async function readBoundedBytes(
  request: Request,
  limit: number,
  tooLargeMessage = "Text is too large",
): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > limit) {
    throw new ValidationError(tooLargeMessage);
  }
  if (!request.body) {
    return new Uint8Array();
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) {
      break;
    }
    const value = next.value;
    if (!value) {
      continue;
    }
    received += value.byteLength;
    if (received > limit) {
      await reader.cancel();
      throw new ValidationError(tooLargeMessage);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function readBoundedText(
  request: Request,
  limit: number,
  tooLargeMessage = "Import is too large",
): Promise<string> {
  return new TextDecoder().decode(await readBoundedBytes(request, limit, tooLargeMessage));
}

export async function readBoundedJson(
  request: Request,
  limit: number,
  tooLargeMessage = "Record JSON is too large",
  invalidJsonMessage = "Record body must be JSON",
): Promise<unknown> {
  const text = await readBoundedText(request, limit, tooLargeMessage);
  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError(invalidJsonMessage);
  }
}

export async function readJson(request: Request): Promise<unknown> {
  return readBoundedJson(request, MAX_RECORD_JSON_BYTES);
}

export async function readJsonOrEmpty(request: Request): Promise<unknown> {
  const text = await readBoundedText(request, MAX_RECORD_JSON_BYTES, "Record JSON is too large");
  if (text === "") {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError("Record body must be JSON");
  }
}

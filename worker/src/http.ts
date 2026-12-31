import {
  ConflictError,
  MAX_PAGE_SIZE,
  MAX_RECORD_JSON_BYTES,
  ModuleDisabledError,
  parseRowId,
  ValidationError,
  fileDisposition,
  type ApiErrorBody,
} from "@workbench/domain";

export function jsonError(status: number, code: string, message: string): Response {
  const body: ApiErrorBody = { error: { code, message } };
  return Response.json(body, { status });
}

export function notFound(): Response {
  return jsonError(404, "NOT_FOUND", "Not found");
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

function pageSizeOf(url: URL): number | undefined {
  const raw = url.searchParams.get("pageSize");
  if (raw === null) {
    return undefined;
  }
  if (!/^[0-9]+$/.test(raw)) {
    throw new ValidationError(`pageSize must be an integer from 1 to ${MAX_PAGE_SIZE}`);
  }
  return Number(raw);
}

export function listQuery(url: URL): { cursor: string | null; pageSize: number | undefined } {
  return { cursor: url.searchParams.get("cursor"), pageSize: pageSizeOf(url) };
}

export function contentDisposition(contentType: string, name: string): string {
  const encoded = encodeURIComponent(name.replace(/[\r\n"]/g, "")).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${fileDisposition(contentType)}; filename*=UTF-8''${encoded}`;
}

/** 边读边数，超过 limit 立即停止并抛出 tooLarge。 */
export async function readBytes(request: Request, limit: number, tooLarge: string): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > limit) {
    throw new ValidationError(tooLarge);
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
      return concatChunks(chunks, received);
    }
    if (!next.value) {
      continue;
    }
    received += next.value.byteLength;
    if (received > limit) {
      await reader.cancel();
      throw new ValidationError(tooLarge);
    }
    chunks.push(next.value);
  }
}

export function concatChunks(chunks: readonly Uint8Array[], byteCount: number): Uint8Array {
  const bytes = new Uint8Array(byteCount);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function readText(request: Request, limit: number, tooLarge: string): Promise<string> {
  return new TextDecoder().decode(await readBytes(request, limit, tooLarge));
}

const RECORD_LIMITS = {
  limit: MAX_RECORD_JSON_BYTES,
  tooLarge: "Record JSON is too large",
  invalid: "Record body must be JSON",
};

function jsonOr400(text: string, invalid: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError(invalid);
  }
}

export async function readJson(request: Request, limits: Partial<typeof RECORD_LIMITS> = {}): Promise<unknown> {
  const { limit, tooLarge, invalid } = { ...RECORD_LIMITS, ...limits };
  return jsonOr400(await readText(request, limit, tooLarge), invalid);
}

/** 空请求体当作空对象。 */
export async function readJsonOrEmpty(request: Request): Promise<unknown> {
  const text = await readText(request, RECORD_LIMITS.limit, RECORD_LIMITS.tooLarge);
  return text === "" ? {} : jsonOr400(text, RECORD_LIMITS.invalid);
}

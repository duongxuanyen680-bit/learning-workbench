import {
  ConflictError,
  MAX_FILE_TEXT_BYTES,
  ValidationError,
  fileDisposition,
  fileObjectKey,
  isTextFileType,
  matchStoredType,
  parseFileCreate,
  parseFileTextPost,
  parseSearchQuery,
  type ObjectStore,
  type UserData,
  type UserId,
} from "@workbench/domain";
import { jsonError, pageSizeOf, parsePathId, readBoundedBytes, readJson } from "./http";

// shortcut: 只给本地模拟用，真要部署前换成 Worker secret
const UPLOAD_SECRET = "workbench-local-upload-secret";

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export function objectStore(bucket: R2Bucket): ObjectStore {
  return {
    async put(key, body) {
      await bucket.put(key, body as ArrayBuffer | Uint8Array | ReadableStream);
    },
    async get(key) {
      const stored = await bucket.get(key);
      if (!stored) {
        return null;
      }
      return { body: stored.body as ReadableStream<Uint8Array>, byteCount: stored.size };
    },
    async delete(key) {
      await bucket.delete(key);
    },
  };
}

function missing(): Response {
  return jsonError(404, "NOT_FOUND", "Not found");
}

function listQuery(url: URL) {
  return {
    cursor: url.searchParams.get("cursor"),
    pageSize: pageSizeOf(url),
  };
}

function base64Url(bytes: Uint8Array): string {
  let out = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index] ?? 0;
    const second = bytes[index + 1] ?? 0;
    const third = bytes[index + 2] ?? 0;
    out += B64[first >> 2];
    out += B64[((first & 3) << 4) | (second >> 4)];
    if (index + 1 < bytes.length) {
      out += B64[((second & 15) << 2) | (third >> 6)];
    }
    if (index + 2 < bytes.length) {
      out += B64[third & 63];
    }
  }
  return out;
}

function uploadPayload(userId: UserId, fileId: string, byteCount: number, exp: number): string {
  return `${userId}\n${fileId}\n${byteCount}\n${exp}`;
}

async function uploadSignature(userId: UserId, fileId: string, byteCount: number, exp: number): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(UPLOAD_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(uploadPayload(userId, fileId, byteCount, exp)));
  return base64Url(new Uint8Array(mac));
}

async function macEquals(expected: string, provided: string): Promise<boolean> {
  const left = new TextEncoder().encode(expected);
  const right = new TextEncoder().encode(provided);
  if (left.byteLength !== right.byteLength) {
    const hashed = await Promise.all([crypto.subtle.digest("SHA-256", left), crypto.subtle.digest("SHA-256", right)]);
    const first = hashed[0];
    const second = hashed[1];
    return crypto.subtle.timingSafeEqual(first, second) && false;
  }
  return crypto.subtle.timingSafeEqual(left, right);
}

function dispositionHeader(contentType: string, name: string): string {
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

async function countBody(body: ReadableStream<Uint8Array> | null, limit: number): Promise<number> {
  if (!body) {
    return 0;
  }
  const reader = body.getReader();
  let received = 0;
  try {
    while (received <= limit) {
      const next = await reader.read();
      if (next.done) {
        break;
      }
      received += next.value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return received;
}

async function storeUpload(
  body: ReadableStream<Uint8Array> | null,
  objects: ObjectStore,
  key: string,
  declared: number,
  text: boolean,
): Promise<{ textOk: boolean } | "size"> {
  if (!body) {
    return "size";
  }
  const source = body.getReader();
  // R2 accepts a request body or FixedLengthStream, not an anonymous stream.
  const fixed = new FixedLengthStream(declared);
  const writer = fixed.writable.getWriter();
  const putPromise = objects.put(key, fixed.readable);
  let received = 0;
  let textOk = true;
  let failed = false;
  const decoder = text ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }) : null;
  try {
    while (!failed) {
      const next = await source.read();
      if (next.done) {
        break;
      }
      const value = next.value;
      if (!value || value.byteLength === 0) {
        continue;
      }
      if (received + value.byteLength > declared) {
        failed = true;
        break;
      }
      received += value.byteLength;
      if (decoder) {
        try {
          const decoded = decoder.decode(value, { stream: true });
          if (decoded.includes("\0")) {
            textOk = false;
          }
        } catch {
          textOk = false;
        }
      }
      await writer.write(value);
    }
    if (decoder && !failed) {
      try {
        const tail = decoder.decode();
        if (tail.includes("\0")) {
          textOk = false;
        }
      } catch {
        textOk = false;
      }
    }
  } catch (error) {
    failed = true;
    await writer.abort(error).catch(() => undefined);
    await putPromise.catch(() => undefined);
    await objects.delete(key);
    throw error;
  } finally {
    await source.cancel().catch(() => undefined);
  }
  if (failed || received !== declared) {
    await writer.abort("size").catch(() => undefined);
    await putPromise.catch(() => undefined);
    await objects.delete(key);
    return "size";
  }
  await writer.close();
  try {
    await putPromise;
  } catch (error) {
    await objects.delete(key);
    throw error;
  }
  return { textOk };
}

async function readHead(objects: ObjectStore, key: string): Promise<Uint8Array | null> {
  const stored = await objects.get(key);
  if (!stored) {
    return null;
  }
  const reader = stored.body.getReader();
  const head = new Uint8Array(32);
  let offset = 0;
  try {
    while (offset < 32) {
      const next = await reader.read();
      if (next.done || !next.value) {
        break;
      }
      const take = Math.min(32 - offset, next.value.byteLength);
      head.set(next.value.subarray(0, take), offset);
      offset += take;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return head.subarray(0, offset);
}

async function assertSignature(url: URL, userId: UserId, fileId: string, byteCount: number, exp: number): Promise<void> {
  const expRaw = url.searchParams.get("exp");
  const sig = url.searchParams.get("sig") ?? "";
  const expMatches = expRaw !== null && /^[0-9]+$/.test(expRaw) && Number(expRaw) === exp;
  const expected = await uploadSignature(userId, fileId, byteCount, exp);
  const matches = expMatches && (await macEquals(expected, sig));
  if (!matches) {
    throw new ValidationError("Upload signature is invalid");
  }
}

async function putContent(
  request: Request,
  url: URL,
  userId: UserId,
  data: UserData,
  objects: ObjectStore,
  fileId: string,
): Promise<Response> {
  const id = parsePathId(fileId);
  const slot = await data.fileSlot(id);
  if (!slot) {
    await request.body?.cancel().catch(() => undefined);
    return missing();
  }
  if (slot.state === "ready") {
    const received = await countBody(request.body, slot.byteCount);
    if (received !== slot.byteCount) {
      throw new ValidationError("File size does not match the declaration");
    }
    return Response.json(slot.file);
  }
  if (slot.state === "expired" || slot.expiresAt === null) {
    await request.body?.cancel().catch(() => undefined);
    await data.expirePendingFile(id);
    throw new ConflictError("Upload expired");
  }
  try {
    await assertSignature(url, userId, id, slot.byteCount, slot.expiresAt);
  } catch (error) {
    await request.body?.cancel().catch(() => undefined);
    throw error;
  }
  const key = fileObjectKey(userId, id);
  const stored = await storeUpload(request.body, objects, key, slot.byteCount, isTextFileType(slot.contentType));
  if (stored === "size") {
    throw new ValidationError("File size does not match the declaration");
  }
  const head = await readHead(objects, key);
  const sniffed = head ? matchStoredType(slot.contentType, head, stored.textOk) : null;
  if (!sniffed) {
    const current = await data.fileSlot(id);
    if (!current || current.state !== "ready") {
      await objects.delete(key);
    }
    throw new ValidationError("File contents do not match its type");
  }
  const file = await data.markFileReady(id, sniffed);
  if (!file) {
    const current = await data.getFile(id);
    if (current?.status === "ready") {
      return Response.json(current);
    }
    await data.expirePendingFile(id);
    throw new ConflictError("Upload expired");
  }
  return Response.json(file);
}

async function getContent(userId: UserId, data: UserData, objects: ObjectStore, fileId: string): Promise<Response> {
  const id = parsePathId(fileId);
  const file = await data.getFile(id);
  if (!file || file.status !== "ready") {
    return missing();
  }
  const stored = await objects.get(fileObjectKey(userId, id));
  if (!stored) {
    return missing();
  }
  const headers = new Headers();
  headers.set("content-type", file.contentType);
  headers.set("content-disposition", dispositionHeader(file.contentType, file.name));
  headers.set("x-content-type-options", "nosniff");
  headers.set("cache-control", "private, no-store");
  headers.set("content-length", String(stored.byteCount));
  return new Response(stored.body as ReadableStream, { status: 200, headers });
}

export async function routeFiles(
  request: Request,
  url: URL,
  userId: UserId,
  data: UserData,
  objects: ObjectStore,
): Promise<Response | null> {
  const path = url.pathname;
  if (path === "/api/search") {
    if (request.method !== "GET") {
      return missing();
    }
    const results = await data.search(parseSearchQuery(url.searchParams.get("q")));
    return Response.json({ results });
  }
  if (path === "/api/files") {
    if (request.method === "GET") {
      const page = await data.listFiles(listQuery(url));
      return Response.json({ files: page.items, nextCursor: page.nextCursor });
    }
    if (request.method === "POST") {
      const input = parseFileCreate(await readJson(request));
      const slot = await data.reserveFile(input);
      if (!slot) {
        return missing();
      }
      const sig = await uploadSignature(userId, slot.id, slot.byteCount, slot.expiresAt);
      return Response.json(
        {
          id: slot.id,
          uploadPath: `/api/files/${slot.id}/content?exp=${slot.expiresAt}&sig=${sig}`,
          method: "PUT",
        },
        { status: 201 },
      );
    }
    return missing();
  }

  const content = path.match(/^\/api\/files\/([^/]+)\/content$/);
  if (content) {
    const fileId = content[1] ?? "";
    if (request.method === "GET") {
      return getContent(userId, data, objects, fileId);
    }
    if (request.method === "PUT") {
      return putContent(request, url, userId, data, objects, fileId);
    }
    return missing();
  }

  const text = path.match(/^\/api\/files\/([^/]+)\/text$/);
  if (text) {
    const id = parsePathId(text[1] ?? "");
    if (request.method === "GET") {
      const state = await data.getFileTextState(id);
      return state === null ? missing() : Response.json({ state });
    }
    if (request.method === "POST") {
      const bytes = await readBoundedBytes(request, MAX_FILE_TEXT_BYTES);
      const command = parseFileTextPost(request.headers.get("content-type"), bytes);
      const saved = await data.saveFileText(id, command);
      if (saved === "missing") {
        return missing();
      }
      if (saved === "not-pdf") {
        throw new ValidationError("File is not a PDF");
      }
      return Response.json({ state: saved });
    }
    return missing();
  }

  const one = path.match(/^\/api\/files\/([^/]+)$/);
  if (!one) {
    return null;
  }
  const id = parsePathId(one[1] ?? "");
  if (request.method === "GET") {
    const file = await data.getFile(id);
    return file ? Response.json(file) : missing();
  }
  if (request.method === "DELETE") {
    const removed = await data.removeFile(id);
    return removed ? Response.json({ id, deleted: true }) : missing();
  }
  return missing();
}

import {
  MAX_PAGE_SIZE,
  MAX_RECORD_JSON_BYTES,
  ModuleDisabledError,
  ROW_ID_PATTERN,
  ValidationError,
  parseAccent,
  type UserData,
  type UserId,
} from "@workbench/domain";
import { manifestById, registry } from "@workbench/modules";
import { jsonError, mapError } from "./http";

const PLANNED = [
  /^\/api\/auth\/register$/,
  /^\/api\/auth\/login$/,
  /^\/api\/auth\/logout$/,
  /^\/api\/account\/export$/,
  /^\/api\/account\/delete$/,
  /^\/api\/files$/,
  /^\/api\/files\/[^/]+$/,
  /^\/api\/layout$/,
];

function parseRowId(value: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw new ValidationError("Invalid id");
  }
  if (!ROW_ID_PATTERN.test(decoded)) {
    throw new ValidationError("Invalid id");
  }
  return decoded;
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

function readAccent(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value) || !("accent" in value)) {
    throw new ValidationError("Accent must be #rrggbb");
  }
  return parseAccent(value.accent);
}

async function readJson(request: Request): Promise<unknown> {
  const declared = request.headers.get("content-length");
  if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > MAX_RECORD_JSON_BYTES) {
    throw new ValidationError("Record JSON is too large");
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_RECORD_JSON_BYTES) {
    throw new ValidationError("Record JSON is too large");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError("Record body must be JSON");
  }
}

export async function handle(
  request: Request,
  assets: Fetcher,
  userId: UserId,
  data: UserData,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  try {
    if (PLANNED.some((pattern) => pattern.test(path))) {
      return jsonError(404, "NOT_FOUND", "Not found");
    }
    if (!path.startsWith("/api/")) {
      return assets.fetch(request);
    }
    if (request.method === "GET" && path === "/api/me") {
      return Response.json({ id: userId });
    }
    if (path === "/api/preferences") {
      if (request.method === "GET") {
        return Response.json(await data.preference());
      }
      if (request.method === "PUT") {
        return Response.json(await data.setAccent(readAccent(await readJson(request))));
      }
      if (request.method === "DELETE") {
        return Response.json(await data.setAccent(null));
      }
    }
    if (request.method === "GET" && path === "/api/modules") {
      const modules = [];
      for (const manifest of registry) {
        modules.push({
          id: manifest.id,
          title: manifest.title,
          version: manifest.version,
          status: await data.moduleState(manifest.id),
        });
      }
      return Response.json({ modules });
    }

    const enable = path.match(/^\/api\/modules\/([^/]+)\/enable$/);
    if (enable && request.method === "POST") {
      const manifest = manifestById(enable[1] ?? "");
      if (!manifest) {
        return jsonError(404, "NOT_FOUND", "Not found");
      }
      const status = await data.enable(manifest.id, manifest.version);
      return Response.json({ id: manifest.id, status });
    }

    const disable = path.match(/^\/api\/modules\/([^/]+)\/disable$/);
    if (disable && request.method === "POST") {
      const manifest = manifestById(disable[1] ?? "");
      if (!manifest) {
        return jsonError(404, "NOT_FOUND", "Not found");
      }
      const status = await data.disable(manifest.id);
      return Response.json({ id: manifest.id, status });
    }

    const records = path.match(/^\/api\/modules\/([^/]+)\/records(?:\/([^/]+))?$/);
    if (records) {
      const manifest = manifestById(records[1] ?? "");
      if (!manifest) {
        return jsonError(404, "NOT_FOUND", "Not found");
      }
      const handleRecords = data.records(manifest.id);
      const recordId = records[2];
      if (request.method === "GET" && recordId === undefined) {
        const page = await handleRecords.list({
          cursor: url.searchParams.get("cursor"),
          pageSize: pageSizeOf(url),
        });
        return Response.json({ records: page.items, nextCursor: page.nextCursor });
      }
      if (recordId === undefined) {
        return jsonError(404, "NOT_FOUND", "Not found");
      }
      const id = parseRowId(recordId);
      if (request.method === "GET") {
        const record = await handleRecords.get(id);
        if (!record) {
          return jsonError(404, "NOT_FOUND", "Not found");
        }
        return Response.json(record);
      }
      if (request.method === "PUT") {
        if ((await data.moduleState(manifest.id)) !== "enabled") {
          throw new ModuleDisabledError();
        }
        const record = await handleRecords.put(id, await readJson(request));
        return Response.json(record);
      }
      if (request.method === "DELETE") {
        const removed = await handleRecords.remove(id);
        if (!removed) {
          return jsonError(404, "NOT_FOUND", "Not found");
        }
        return Response.json({ id, deleted: true });
      }
    }

    return jsonError(404, "NOT_FOUND", "Not found");
  } catch (error) {
    return mapError(error);
  }
}

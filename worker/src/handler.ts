import {
  ModuleDisabledError,
  ValidationError,
  parseAccent,
  parseChangesSince,
  parseGoal,
  parseWorkspaceExport,
  storeZip,
  type ObjectStore,
  type UserData,
  type UserId,
} from "@workbench/domain";
import { manifestById, registry } from "@workbench/modules";
import { routeBlocks } from "./blocks";
import { routeDatabases } from "./databases";
import { routeFiles } from "./files";
import { jsonError, mapError, pageSizeOf, parsePathId, readJson } from "./http";
import { routePages } from "./pages";
import { routeReview } from "./review";

const PLANNED = [
  /^\/api\/auth\/register$/,
  /^\/api\/auth\/login$/,
  /^\/api\/auth\/logout$/,
  /^\/api\/account\/delete$/,
  /^\/api\/layout$/,
];

function readAccent(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value) || !("accent" in value)) {
    throw new ValidationError("Accent must be #rrggbb");
  }
  return parseAccent(value.accent);
}

export async function handle(
  request: Request,
  assets: Pick<Fetcher, "fetch">,
  userId: UserId,
  data: UserData,
  objects: ObjectStore,
  options: { localAtomic?: boolean } = {},
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  try {
    if (PLANNED.some((pattern) => pattern.test(path))) {
      return jsonError(404, "NOT_FOUND", "Not found");
    }
    if (request.method === "POST" && path === "/api/account/export") {
      const includeFiles = parseWorkspaceExport(await readJson(request));
      const parts = await data.exportWorkspace(includeFiles);
      const entries: { name: string; data: Uint8Array }[] = [];
      const encoder = new TextEncoder();
      for (const part of parts) {
        if ("text" in part) {
          entries.push({ name: part.name, data: encoder.encode(part.text) });
          continue;
        }
        const stored = await objects.get(part.r2Key);
        if (!stored) {
          throw new Error("Export entry missing");
        }
        entries.push({
          name: part.name,
          data: new Uint8Array(await new Response(stored.body as ReadableStream).arrayBuffer()),
        });
      }
      return new Response(storeZip(entries), {
        headers: {
          "content-type": "application/zip",
          "content-disposition": 'attachment; filename="workbench.zip"',
        },
      });
    }
    if (!path.startsWith("/api/")) {
      return assets.fetch(request);
    }
    if (path === "/api/settings/goal" && request.method === "GET") {
      return Response.json({ goal: await data.getGoal() });
    }
    if (path === "/api/settings/goal" && request.method === "PUT") {
      return Response.json({ goal: await data.putGoal(parseGoal(await readJson(request))) });
    }
    if (request.method === "GET" && path === "/api/me") {
      return Response.json({ id: userId });
    }
    if (request.method === "GET" && path === "/api/changes") {
      const since = parseChangesSince(url.searchParams.get("since"));
      const page = await data.listChanges(since, {
        cursor: url.searchParams.get("cursor"),
        pageSize: pageSizeOf(url),
      });
      return Response.json({ changes: page.items, nextCursor: page.nextCursor });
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
      const id = parsePathId(recordId);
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

    const review = await routeReview(request, url, data);
    if (review) {
      return review;
    }
    const databases = await routeDatabases(request, url, data);
    if (databases) {
      return databases;
    }
    const files = await routeFiles(request, url, userId, data, objects);
    if (files) {
      return files;
    }
    const blocks = await routeBlocks(request, url, data, options.localAtomic);
    if (blocks) {
      return blocks;
    }
    const pages = await routePages(request, url, data);
    if (pages) {
      return pages;
    }
    return jsonError(404, "NOT_FOUND", "Not found");
  } catch (error) {
    return mapError(error);
  }
}

import {
  MAX_IMPORT_TEXT_BYTES,
  ValidationError,
  parseCellRequest,
  parseDatabaseCreate,
  parseIdempotencyKey,
  parsePropertyCreate,
  parsePropertyPatch,
  parseRowCreate,
  type UserData,
} from "@workbench/domain";
import { jsonError, pageSizeOf, parsePathId, readBoundedText, readJson } from "./http";

function missing(): Response {
  return jsonError(404, "NOT_FOUND", "Not found");
}

function listQuery(url: URL) {
  return {
    cursor: url.searchParams.get("cursor"),
    pageSize: pageSizeOf(url),
    unfiltered: url.searchParams.get("unfiltered") === "1",
  };
}

export async function routeDatabases(request: Request, url: URL, data: UserData): Promise<Response | null> {
  const path = url.pathname;
  if (request.method === "POST" && path === "/api/databases") {
    const created = await data.createDatabase(parseDatabaseCreate(await readJson(request)));
    return created ? Response.json(created, { status: 201 }) : missing();
  }
  if (request.method === "GET" && path === "/api/databases") {
    const page = await data.listVisibleDatabases(listQuery(url));
    return Response.json({ databases: page.items, nextCursor: page.nextCursor });
  }

  const view = path.match(/^\/api\/databases\/([^/]+)\/view$/);
  if (view && request.method === "PUT") {
    const stored = await data.replaceDatabaseView(parsePathId(view[1] ?? ""), await readJson(request));
    return stored ? Response.json(stored) : missing();
  }

  const properties = path.match(/^\/api\/databases\/([^/]+)\/properties$/);
  if (properties && request.method === "POST") {
    const created = await data.createDatabaseProperty(
      parsePathId(properties[1] ?? ""),
      parsePropertyCreate(await readJson(request)),
    );
    return created ? Response.json(created, { status: 201 }) : missing();
  }

  const property = path.match(/^\/api\/databases\/([^/]+)\/properties\/([^/]+)$/);
  if (property) {
    const databaseId = parsePathId(property[1] ?? "");
    const propertyId = parsePathId(property[2] ?? "");
    if (request.method === "PATCH") {
      const current = await data.getDatabase(databaseId);
      const stored = current?.properties.find((item) => item.id === propertyId);
      if (!current || !stored) {
        return missing();
      }
      const updated = await data.updateDatabaseProperty(databaseId, propertyId, parsePropertyPatch(stored.type, await readJson(request)));
      return updated ? Response.json(updated) : missing();
    }
    if (request.method === "DELETE") {
      const removed = await data.deleteDatabaseProperty(databaseId, propertyId);
      return removed ? Response.json({ id: propertyId, deleted: true }) : missing();
    }
  }

  const cells = path.match(/^\/api\/databases\/([^/]+)\/rows\/([^/]+)\/cells$/);
  if (cells && request.method === "PUT") {
    const row = await data.setDatabaseCell(
      parsePathId(cells[1] ?? ""),
      parsePathId(cells[2] ?? ""),
      parseCellRequest(await readJson(request)),
    );
    return row ? Response.json(row) : missing();
  }

  const row = path.match(/^\/api\/databases\/([^/]+)\/rows\/([^/]+)$/);
  if (row && request.method === "DELETE") {
    const databaseId = parsePathId(row[1] ?? "");
    const pageId = parsePathId(row[2] ?? "");
    const removed = await data.trashDatabaseRow(databaseId, pageId);
    return removed ? Response.json({ id: pageId, deleted: true }) : missing();
  }

  const rows = path.match(/^\/api\/databases\/([^/]+)\/rows$/);
  if (rows) {
    const databaseId = parsePathId(rows[1] ?? "");
    if (request.method === "GET") {
      const page = await data.queryDatabase(databaseId, listQuery(url));
      return page ? Response.json({ rows: page.items, nextCursor: page.nextCursor }) : missing();
    }
    if (request.method === "POST") {
      const row = parseRowCreate(await readJson(request));
      const created = await data.createDatabaseRow(
        databaseId,
        row.title,
        parseIdempotencyKey(request.headers.get("Idempotency-Key")),
        row.templateId,
      );
      return created ? Response.json(created, { status: 201 }) : missing();
    }
  }

  const csv = path.match(/^\/api\/databases\/([^/]+)\/csv$/);
  if (csv) {
    const databaseId = parsePathId(csv[1] ?? "");
    if (request.method === "GET") {
      const stored = await data.databaseCsv(databaseId);
      if (!stored) {
        return missing();
      }
      return new Response(stored.csv, {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "x-workbench-export-note": encodeURIComponent(stored.note),
        },
      });
    }
    if (request.method === "POST") {
      const contentType = request.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().startsWith("text/csv")) {
        throw new ValidationError("Content-Type must be text/csv");
      }
      const key = parseIdempotencyKey(request.headers.get("Idempotency-Key"));
      if (key === null) {
        throw new ValidationError("Idempotency key is required");
      }
      const text = await readBoundedText(request, MAX_IMPORT_TEXT_BYTES);
      const stored = await data.importDatabaseCsv(databaseId, text, key);
      return stored ? Response.json({ rowIds: stored.rowIds }, { status: 201 }) : missing();
    }
  }

  const database = path.match(/^\/api\/databases\/([^/]+)$/);
  if (database && request.method === "GET") {
    const stored = await data.getDatabase(parsePathId(database[1] ?? ""));
    return stored ? Response.json(stored) : missing();
  }

  return null;
}

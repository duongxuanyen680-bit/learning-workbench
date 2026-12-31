import { forUser, purgeExpiredPages } from "@workbench/dal";
import type { ObjectStore, UserId } from "@workbench/domain";
import { handle } from "../../../worker/src/handler";
import { jsonError, mapError, pageSizeOf } from "../../../worker/src/http";
import {
  dangleReviewSubject,
  ensureTestUser,
  resetReviewFixture,
  resolveTestIdentity,
  resolveTestNow,
} from "../../../worker/src/test-identity";
import type { FetchHandler } from "./http-node";
import { buildReviewSeed } from "./review-seed";

const TEST_WORKSPACE = "/api/x-workbench-test-workspace";

export interface LocalHandlerDeps {
  db: D1Database;
  objects: ObjectStore;
  assets: Pick<Fetcher, "fetch">;
}

async function workspace(request: Request, deps: LocalHandlerDeps, userId: UserId): Promise<Response> {
  const url = new URL(request.url);
  const data = forUser(deps.db, userId, deps.objects);
  const databaseId = url.searchParams.get("databaseId");
  if (databaseId !== null) {
    const page = await data.queryDatabase(databaseId, {
      cursor: url.searchParams.get("cursor"),
      pageSize: pageSizeOf(url),
    });
    if (!page) {
      return jsonError(404, "NOT_FOUND", "Not found");
    }
    return Response.json({ rows: page.items, nextCursor: page.nextCursor });
  }
  const pages = await data.listPages();
  const databases = await data.listDatabases();
  const blocks = [];
  for (const page of pages.items) {
    const listed = await data.listBlocks(page.id);
    blocks.push(...listed.items);
  }
  const views = [];
  for (const database of databases.items) {
    const listed = await data.listDatabaseViews(database.id);
    views.push(...listed.items);
  }
  const files = await data.workspaceFiles();
  return Response.json({ pages, blocks, databases, views, files });
}

function dangleField(payload: unknown, key: string): string | null {
  if (typeof payload !== "object" || payload === null || !(key in payload)) {
    return null;
  }
  const value = Reflect.get(payload, key);
  return typeof value === "string" && value !== "" ? value : null;
}

export function createTestHandler(deps: LocalHandlerDeps): FetchHandler {
  return async (request: Request): Promise<Response> => {
    try {
      const pathname = new URL(request.url).pathname;
      const now = resolveTestNow(request);
      if (pathname === "/__scheduled") {
        await purgeExpiredPages(deps.db, deps.objects, now);
        return new Response("Ran scheduled event", { status: 200 });
      }
      const userId = resolveTestIdentity(request);
      await ensureTestUser(deps.db, userId);
      if (pathname === "/api/x-workbench-test-review-seed" && request.method === "GET") {
        return Response.json(buildReviewSeed());
      }
      if (pathname === "/api/x-workbench-test-review-reset" && request.method === "POST") {
        await resetReviewFixture(deps.db, userId);
        return Response.json({ reset: true });
      }
      if (pathname === "/api/x-workbench-test-review-dangle" && request.method === "POST") {
        const payload: unknown = await request.json();
        const itemId = dangleField(payload, "itemId");
        const subjectId = dangleField(payload, "subjectId");
        if (itemId === null || subjectId === null) {
          return jsonError(400, "VALIDATION_ERROR", "Invalid dangle");
        }
        const ok = await dangleReviewSubject(deps.db, userId, itemId, subjectId);
        return ok ? Response.json({ dangled: true }) : jsonError(404, "NOT_FOUND", "Not found");
      }
      if (pathname === TEST_WORKSPACE) {
        return await workspace(request, deps, userId);
      }
      return await handle(
        request,
        deps.assets,
        userId,
        forUser(deps.db, userId, deps.objects, () => now),
        deps.objects,
        { localAtomic: true },
      );
    } catch (error) {
      return mapError(error);
    }
  };
}

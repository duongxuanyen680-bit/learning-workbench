import { forUser, purgeExpiredPages } from "@workbench/dal";
import { buildReviewSeed, type UserId } from "@workbench/domain";
import { objectStore } from "./r2-object-store";
import { handle } from "./handler";
import { jsonError, mapError, pageSizeOf } from "./http";
import { dangleReviewSubject, ensureTestUser, resetReviewFixture, resolveTestIdentity, resolveTestNow } from "./test-identity";

const TEST_WORKSPACE = "/api/x-workbench-test-workspace";

async function workspace(request: Request, env: Env, userId: UserId): Promise<Response> {
  const url = new URL(request.url);
  const objects = objectStore(env.FILES);
  const data = forUser(env.DB, userId, objects);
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

// Test entry only. prod.ts does not import this file, so the production bundle cannot link it.
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const userId = resolveTestIdentity(request);
      const now = resolveTestNow(request);
      await ensureTestUser(env.DB, userId);
      const pathname = new URL(request.url).pathname;
      if (pathname === "/api/x-workbench-test-review-seed" && request.method === "GET") {
        return Response.json(buildReviewSeed());
      }
      if (pathname === "/api/x-workbench-test-review-reset" && request.method === "POST") {
        await resetReviewFixture(env.DB, userId);
        return Response.json({ reset: true });
      }
      if (pathname === "/api/x-workbench-test-review-dangle" && request.method === "POST") {
        const payload: unknown = await request.json();
        const itemId = dangleField(payload, "itemId");
        const subjectId = dangleField(payload, "subjectId");
        if (itemId === null || subjectId === null) {
          return jsonError(400, "VALIDATION_ERROR", "Invalid dangle");
        }
        const ok = await dangleReviewSubject(env.DB, userId, itemId, subjectId);
        return ok ? Response.json({ dangled: true }) : jsonError(404, "NOT_FOUND", "Not found");
      }
      if (pathname === TEST_WORKSPACE) {
        return await workspace(request, env, userId);
      }
      const objects = objectStore(env.FILES);
      return await handle(request, env.ASSETS, userId, forUser(env.DB, userId, objects, () => now), objects);
    } catch (error) {
      return mapError(error);
    }
  },
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await purgeExpiredPages(env.DB, objectStore(env.FILES), controller.scheduledTime);
  },
} satisfies ExportedHandler<Env>;

import { forUser, purgeExpiredPages } from "@workbench/dal";
import type { UserId } from "@workbench/domain";
import { objectStore } from "./files";
import { handle } from "./handler";
import { mapError } from "./http";
import { ensureTestUser, resolveTestIdentity, resolveTestNow } from "./test-identity";

const TEST_WORKSPACE = "/api/x-workbench-test-workspace";

async function workspace(env: Env, userId: UserId): Promise<Response> {
  const objects = objectStore(env.FILES);
  const data = forUser(env.DB, userId, objects);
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

// Test entry only. prod.ts does not import this file, so the production bundle cannot link it.
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const userId = resolveTestIdentity(request);
      const now = resolveTestNow(request);
      await ensureTestUser(env.DB, userId);
      if (new URL(request.url).pathname === TEST_WORKSPACE) {
        return workspace(env, userId);
      }
      const objects = objectStore(env.FILES);
      return handle(request, env.ASSETS, userId, forUser(env.DB, userId, objects, () => now), objects);
    } catch (error) {
      return mapError(error);
    }
  },
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await purgeExpiredPages(env.DB, objectStore(env.FILES), controller.scheduledTime);
  },
} satisfies ExportedHandler<Env>;

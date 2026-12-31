import { forUser, purgeExpiredPages } from "@workbench/dal";
import { DEFAULT_USER_ID, type ObjectStore } from "@workbench/domain";
import { handle } from "@workbench/worker";
import type { FetchHandler } from "./http-node";

export interface LocalHandlerDeps {
  db: D1Database;
  objects: ObjectStore;
  assets: Pick<Fetcher, "fetch">;
}

interface ProdHandler {
  fetch: FetchHandler;
  runScheduled(now?: number): Promise<void>;
}

export function createProdHandler(deps: LocalHandlerDeps): ProdHandler {
  return {
    async fetch(request: Request): Promise<Response> {
      return handle(
        request,
        deps.assets,
        DEFAULT_USER_ID,
        forUser(deps.db, DEFAULT_USER_ID, deps.objects),
        deps.objects,
        { localAtomic: true },
      );
    },
    async runScheduled(now = Date.now()): Promise<void> {
      await purgeExpiredPages(deps.db, deps.objects, now);
    },
  };
}

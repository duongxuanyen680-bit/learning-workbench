import { forUser, purgeExpiredPages } from "@workbench/dal";
import { handle } from "../../../worker/src/handler";
import { resolveIdentity } from "../../../worker/src/identity";
import type { FetchHandler } from "./http-node";
import type { LocalHandlerDeps } from "./test-handler";

export interface ProdHandler {
  fetch: FetchHandler;
  runScheduled(now?: number): Promise<void>;
}

export function createProdHandler(deps: LocalHandlerDeps): ProdHandler {
  return {
    async fetch(request: Request): Promise<Response> {
      const userId = resolveIdentity(request);
      return handle(
        request,
        deps.assets,
        userId,
        forUser(deps.db, userId, deps.objects),
        deps.objects,
        { localAtomic: true },
      );
    },
    async runScheduled(now = Date.now()): Promise<void> {
      await purgeExpiredPages(deps.db, deps.objects, now);
    },
  };
}

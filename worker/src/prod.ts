import { forUser, purgeExpiredPages } from "@workbench/dal";
import { objectStore } from "./r2-object-store";
import { handle } from "./handler";
import { resolveIdentity } from "./identity";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const userId = resolveIdentity(request);
    const objects = objectStore(env.FILES);
    return handle(request, env.ASSETS, userId, forUser(env.DB, userId, objects), objects);
  },
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await purgeExpiredPages(env.DB, objectStore(env.FILES), controller.scheduledTime);
  },
} satisfies ExportedHandler<Env>;

import { forUser, purgeExpiredPages } from "@workbench/dal";
import { handle } from "./handler";
import { resolveIdentity } from "./identity";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const userId = resolveIdentity(request);
    return handle(request, env.ASSETS, userId, forUser(env.DB, userId));
  },
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await purgeExpiredPages(env.DB, controller.scheduledTime);
  },
} satisfies ExportedHandler<Env>;

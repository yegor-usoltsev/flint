import { definePlugin } from "nitro";

import { env } from "~/server/env.server";
import { log } from "~/server/log.server";
import { startServerRuntime } from "~/server/server-runtime";
import { purgeTrash } from "~/server/trash";

export default definePlugin(() => {
  Bun.cron(env.TRASH_PURGE_CRON, async () => {
    try {
      const runtime = await startServerRuntime();

      await runtime.runPromise(purgeTrash());
    } catch (error) {
      log.error({ err: error }, "Trash purge failed");
    }
  }).unref();
});

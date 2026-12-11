import { definePlugin } from "nitro";

import { env } from "~/server/env.server";
import { log } from "~/server/log.server";
import { appRuntime } from "~/server/runtime";
import { purgeTrash } from "~/server/trash";

export default definePlugin(() => {
  Bun.cron(env.TRASH_PURGE_CRON, async () => {
    try {
      await appRuntime().runPromise(purgeTrash());
    } catch (error) {
      log.error({ err: error }, "Trash purge failed");
    }
  }).unref();
});

import { definePlugin } from "nitro";

import { env } from "~/server/env.server";
import { log } from "~/server/log.server";
import { startServerRuntime } from "~/server/server-runtime";
import { sweepStorage } from "~/server/storage/sweep";

export default definePlugin(() => {
  Bun.cron(env.STORAGE_SWEEP_CRON, async () => {
    try {
      const runtime = await startServerRuntime();

      await runtime.runPromise(sweepStorage());
    } catch (error) {
      log.error({ err: error }, "Storage sweep failed");
    }
  }).unref();
});

import { definePlugin } from "nitro";

import { log } from "~/server/log";
import { shutdown } from "~/server/runtime";
import { startServerRuntime } from "~/server/server-runtime";

const start = async () => {
  try {
    await startServerRuntime({ jobs: true });
  } catch (error) {
    log.fatal({ err: error }, "Flint failed to start");
    process.exit(1);
  }
};

export default definePlugin((nitroApp) => {
  void start();
  // oxlint-disable-next-line typescript/strict-void-return -- Nitro types runtime hooks as void, but hookable awaits the promise before the process exits.
  nitroApp.hooks.hook("close", async () => {
    await shutdown();
  });
});

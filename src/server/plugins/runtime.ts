import { definePlugin } from "nitro";

import { log } from "~/server/log";
import { shutdown, startServerRuntime } from "~/server/runtime";

const start = async () => {
  try {
    await startServerRuntime();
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

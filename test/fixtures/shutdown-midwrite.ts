import { Effect } from "effect";

import { uploadFile } from "~/server/attachments/upload";
import { shutdown } from "~/server/runtime";
import { startServerRuntime } from "~/server/server-runtime";

const [userId = "", issueKey = "", deadline = "3 seconds"] =
  process.argv.slice(2);

const server = await startServerRuntime();

const writing = server.runPromiseExit(
  Effect.uninterruptible(
    uploadFile(
      { userId },
      { issueKey },
      new File(["mid-write"], "mid.txt", { type: "text/plain" })
    )
  )
);

console.info("writing");

for await (const line of console) {
  if (line.trim() === "shutdown") {
    break;
  }
}

const began = performance.now();

await shutdown(deadline === "3 seconds" ? "3 seconds" : "300 millis");

const shutdownMs = Math.round(performance.now() - began);
const exit = await Promise.race([writing, Bun.sleep(2000).then(() => null)]);

console.info(
  JSON.stringify({
    shutdownMs,
    upload: exit === null ? "unfinished" : exit._tag,
  })
);

process.exit(0);

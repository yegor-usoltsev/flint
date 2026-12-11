import { Deferred, Effect } from "effect";

import { shutdown } from "~/server/runtime";
import { startServerRuntime } from "~/server/server-runtime";

const server = await startServerRuntime();
const started = Deferred.makeUnsafe<true>();

void server.runPromiseExit(
  Effect.uninterruptible(
    Effect.andThen(Deferred.succeed(started, true), Effect.sleep("5 seconds"))
  )
);

await server.runPromise(Deferred.await(started));

const before = performance.now();

await shutdown("200 millis");

console.info(
  JSON.stringify({ withinDeadline: performance.now() - before < 1000 })
);

process.exit(0);

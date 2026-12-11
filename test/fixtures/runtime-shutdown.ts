import { Effect } from "effect";

import { db } from "~/server/db.server";
import { Db } from "~/server/db/db";
import { shutdown } from "~/server/runtime";
import { startServerRuntime } from "~/server/server-runtime";

import { outcome } from "../runtime";

const query = Effect.gen(function* () {
  const current = yield* Db;

  return yield* current`select 1 as one`;
});

const server = await startServerRuntime();
const before = await server.runPromise(query);

await Promise.all([shutdown(), shutdown()]);

await shutdown();

console.info(
  JSON.stringify({
    before,
    pool: await outcome(db`select 1`),
    runtime: await outcome(server.runPromise(query)),
  })
);

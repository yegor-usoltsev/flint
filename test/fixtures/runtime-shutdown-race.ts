import { Effect } from "effect";

import { Db } from "~/server/db/db";
import { appRuntime, shutdown } from "~/server/runtime";

const pending = shutdown();
const created = appRuntime();

await pending;

const kept = appRuntime() === created;

const query = await created.runPromise(
  Effect.flatMap(Db, (db) => db`select 1 as one`)
);

await shutdown();

console.info(JSON.stringify({ kept, query }));

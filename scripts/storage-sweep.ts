import { Effect } from "effect";

import { runApp } from "~/server/runtime";
import { sweepStorage } from "~/server/storage-sweep.server";

const { objects, rows } = await runApp(
  Effect.promise(async () => await sweepStorage())
);

console.info(
  `Deleted ${objects} orphaned objects and ${rows} unused logo attachments`
);

import { parseArgs } from "node:util";

import { runApp } from "~/server/runtime";
import { findOrphans } from "~/server/storage/orphans";

const { values } = parseArgs({
  allowPositionals: false,
  options: {
    delete: { default: false, type: "boolean" },
    prefix: { type: "string" },
  },
  strict: true,
});

const queue = values.delete;
const { prefix } = values;

const { listed, orphans } = await runApp(
  findOrphans(prefix === undefined ? { queue } : { prefix, queue })
);

for (const key of orphans) {
  console.info(key);
}

console.info(
  queue
    ? `Queued ${orphans.length} of ${listed} objects for deletion; the next drain deletes them`
    : `${orphans.length} of ${listed} objects have no attachment; run again with --delete to remove them`
);

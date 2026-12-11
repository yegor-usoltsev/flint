import { parseArgs } from "node:util";

import { runApp } from "~/server/runtime";
import { findOrphans } from "~/server/storage/orphans";

const { values } = parseArgs({
  allowPositionals: false,
  options: {
    "bucket-belongs-to-this-deployment": { default: false, type: "boolean" },
    delete: { default: false, type: "boolean" },
    prefix: { type: "string" },
  },
  strict: true,
});

const owned = values["bucket-belongs-to-this-deployment"];

if (values.delete && !owned) {
  console.error(
    "Refusing to delete: objects of another deployment that shares this bucket look like orphans here. Add --bucket-belongs-to-this-deployment only if no other database stores files in this bucket."
  );
  process.exit(2);
}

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
    : `${orphans.length} of ${listed} objects have no attachment in this database. Another deployment that shares the bucket may still use them; only if this bucket belongs to this deployment alone, run again with --delete --bucket-belongs-to-this-deployment to remove them`
);

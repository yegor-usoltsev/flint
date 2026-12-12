import { Effect } from "effect";

import { Db, sql } from "~/server/db/db";
import { ObjectDeletions } from "~/server/storage/deletions";
import { Storage } from "~/server/storage/storage";

export const findOrphans = Effect.fn("findOrphans")(function* (options: {
  readonly prefix?: string;
  readonly queue: boolean;
}) {
  const db = yield* Db;
  const storage = yield* Storage;
  const orphans: string[] = [];
  let listed = 0;
  let startAfter: string | undefined;

  for (;;) {
    const page = yield* storage.list({
      maxKeys: 1000,
      prefix: options.prefix,
      startAfter,
    });

    const keys = page.objects.map(({ key }) => key);

    listed += keys.length;

    if (keys.length > 0) {
      const known = yield* db<{ key: string }>`
        select storage_key as key from attachments
        where storage_key = any(${sql.array(keys, "text")})
        union all
        select storage_key from object_deletions
        where deleted_at is null
          and storage_key = any(${sql.array(keys, "text")})
      `;

      const kept = new Set(known.map(({ key }) => key));

      orphans.push(...keys.filter((key) => !kept.has(key)));
    }

    startAfter = keys.at(-1);

    if (!page.truncated || startAfter === undefined) {
      break;
    }
  }

  if (options.queue) {
    yield* ObjectDeletions.enqueue(orphans);
    yield* ObjectDeletions.wake;
  }

  return { listed, orphans };
});

import { Effect, Exit } from "effect";

import { Config } from "~/server/config";
import { Db, sql } from "~/server/db/db";
import { ObjectDeletions } from "~/server/storage/deletions";
import { Storage } from "~/server/storage/storage";

const hour = 60 * 60 * 1000;
const day = 24 * hour;

const sweepPrefix = Effect.fn("sweepPrefix")(function* (
  prefix: string,
  before: Date
) {
  const db = yield* Db;
  const storage = yield* Storage;
  const deletions = yield* ObjectDeletions;
  let objects = 0;
  let deferred = 0;
  let startAfter: string | undefined;

  for (;;) {
    const page = yield* storage.list({ maxKeys: 1000, prefix, startAfter });

    const old = page.objects.flatMap(({ key, lastModified }) =>
      lastModified !== undefined && lastModified < before ? [key] : []
    );

    deferred += page.objects.length - old.length;

    if (old.length > 0) {
      const known = yield* db<{ key: string }>`
        select storage_key as key from attachments
        where storage_key = any(${sql.array(old, "text")})
        union all
        select storage_key from object_deletions
        where storage_key = any(${sql.array(old, "text")})
      `;

      const kept = new Set(known.map(({ key }) => key));
      const orphans = old.filter((key) => !kept.has(key));

      yield* deletions.enqueue(orphans);
      objects += orphans.length;
    }

    startAfter = page.objects.at(-1)?.key;

    if (!page.truncated || startAfter === undefined) {
      return { deferred, objects };
    }
  }
});

export const sweepStorage = Effect.fn("sweepStorage")(function* (
  before?: Date
) {
  const config = yield* Config;
  const db = yield* Db;
  const deletions = yield* ObjectDeletions;

  const cutoff =
    before ?? new Date(Date.now() - config.draftUploadRetentionDays * day);

  const rows = yield* db<{ id: string }>`
    delete from attachments a
    where a.issue_id is null and a.wiki_page_id is null
      and a.created_at < ${cutoff}
      and not exists (
        select 1 from workspaces w where w.logo_attachment_id = a.id
      )
    returning a.id
  `;

  const orphansBefore = new Date(Math.max(cutoff.getTime(), Date.now() - day));

  const workspaces = yield* db<{ id: string }>`
    select id from workspaces
    union
    select workspace_id as id from pending_prefixes
  `;

  const listed = yield* Effect.exit(
    Effect.gen(function* () {
      let objects = 0;
      const unfinished = new Set<string>();

      for (const { id } of workspaces) {
        const swept = yield* sweepPrefix(`${id}/`, orphansBefore);

        objects += swept.objects;

        if (swept.deferred > 0) {
          unfinished.add(id);
        }
      }

      return { objects, unfinished };
    })
  );

  const drained = yield* deletions.drain({ retry: true });

  if (Exit.isFailure(listed)) {
    yield* Effect.logWarning("Storage sweep could not list the bucket", {
      ...drained,
    });

    return yield* Effect.failCause(listed.cause);
  }

  yield* db`
    delete from pending_prefixes p
    where exists (select 1 from workspaces w where w.id = p.workspace_id)
      or (
        p.created_at < ${new Date(orphansBefore.getTime() - hour)}
        and not p.workspace_id = any(${sql.array([...listed.value.unfinished], "uuid")})
      )
  `;

  const result = { objects: listed.value.objects, rows: rows.length };

  yield* Effect.logInfo("Storage sweep finished", { ...result, ...drained });

  return result;
});

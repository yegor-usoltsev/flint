import { Effect } from "effect";

import { Config } from "~/server/config";
import { Db } from "~/server/db/db";
import { ObjectDeletions } from "~/server/storage/deletions";

const day = 24 * 60 * 60 * 1000;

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

  const drained = yield* deletions.drain({ retry: true });

  yield* db`
    delete from object_deletions
    where deleted_at < now() - interval '1 day'
  `;
  const result = { rows: rows.length, ...drained };

  yield* Effect.logInfo("Storage sweep finished", result);

  return result;
});

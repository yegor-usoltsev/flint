import { Effect } from "effect";

import { notFound } from "~/contract/errors";
import { Db, sql } from "~/server/db/db";

export const moveAfter = Effect.fn("moveAfter")(function* (
  table: "labels" | "projects",
  workspaceId: string,
  id: string,
  after: string | null
) {
  const db = yield* Db;

  yield* db`select 1 from workspaces where id = ${workspaceId} for update`;

  const rows = yield* db<{ id: string }>`
    select id from ${sql(table)} where workspace_id = ${workspaceId}
    order by position, created_at, id
  `;

  const moving = id.toLowerCase();

  if (after?.toLowerCase() === moving) {
    return;
  }

  const ids = rows.flatMap((row) => (row.id === moving ? [] : [row.id]));
  const index = after === null ? 0 : ids.indexOf(after.toLowerCase()) + 1;

  if (after !== null && index === 0) {
    yield* notFound(table === "labels" ? "Label" : "Project");
  }

  ids.splice(index, 0, moving);

  yield* db`
    update ${sql(table)} t set position = o.ordinality - 1
    from unnest(${sql.array(ids, "uuid")}) with ordinality as o(id, ordinality)
    where t.id = o.id
  `;
});

import { Effect } from "effect";
import { generateKeyBetween } from "fractional-indexing";

import type { Actor } from "~/contract/auth";
import type { WikiNodeKind } from "~/contract/wiki";
import { Db } from "~/server/db/db";
import { Realtime } from "~/server/realtime/hub";
import { parentOf, titleFromPath } from "~/server/wiki/paths";

export const lockTree = Effect.fn("lockTree")(function* (workspaceId: string) {
  const db = yield* Db;

  yield* db`
    select pg_advisory_xact_lock(hashtext('flint_wiki'), hashtext(${workspaceId}))
  `;
});

export const lastSortKey = Effect.fn("lastSortKey")(function* (
  workspaceId: string,
  parent: string
) {
  const db = yield* Db;

  const [row] = yield* db<{ last: string | null }>`
    select max(w.sort_key) as last from wiki_pages w
    where w.workspace_id = ${workspaceId} and w.deleted_at is null
      and regexp_replace(w.path, '/?[^/]+$', '') = ${parent}
  `;

  return generateKeyBetween(row?.last ?? null, null);
});

export interface Content {
  body: string;
  title: string;
}

interface NewNode {
  id: string;
  kind: WikiNodeKind;
  path: string;
  sortKey: string | null;
  workspaceId: string;
}

export const insertNode = Effect.fn("insertNode")(function* (
  actor: Actor,
  node: NewNode,
  next: Content
) {
  const db = yield* Db;

  const sortKey =
    node.sortKey ?? (yield* lastSortKey(node.workspaceId, parentOf(node.path)));

  const inserted = yield* db<{ id: string }>`
    insert into wiki_pages (
      id, workspace_id, kind, path, sort_key, title, body_md, updated_by
    ) values (
      ${node.id}, ${node.workspaceId}, ${node.kind}, ${node.path}, ${sortKey},
      ${next.title}, ${next.body}, ${actor.userId}
    )
    on conflict do nothing
    returning id
  `;

  if (inserted.length === 0) {
    return false;
  }

  yield* db`
    insert into wiki_revisions (
      page_id, revision, title, body_md, author_id, via_token_id
    ) values (
      ${node.id}, 1, ${next.title}, ${next.body}, ${actor.userId},
      ${actor.tokenId ?? null}
    )
  `;

  return true;
});

export const ensureParents = Effect.fn("ensureParents")(function* (
  actor: Actor,
  workspaceId: string,
  path: string
) {
  const segments = path.split("/").slice(0, -1);

  for (const [index] of segments.entries()) {
    const parent = segments.slice(0, index + 1).join("/");

    yield* insertNode(
      actor,
      {
        id: Bun.randomUUIDv7(),
        kind: "folder",
        path: parent,
        sortKey: null,
        workspaceId,
      },
      { body: "", title: titleFromPath(parent) }
    );
  }
});

export const pageChanged = (workspaceId: string, id: string) =>
  Realtime.publish(workspaceId, { entity: "wiki", id, projectId: null });

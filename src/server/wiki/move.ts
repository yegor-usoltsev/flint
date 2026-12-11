import { Effect } from "effect";

import type { Actor } from "~/contract/auth";
import { conflict, invalid, notFound } from "~/contract/errors";
import { maxWikiPath } from "~/contract/wiki";
import type { MovePage } from "~/contract/wiki";
import { Db } from "~/server/db/db";
import { parentOf } from "~/server/wiki/paths";
import { findPageById, selectPage } from "~/server/wiki/read";
import {
  ensureParents,
  lastSortKey,
  lockTree,
  pageChanged,
} from "~/server/wiki/tree";

const subtreeLongest = Effect.fn("subtreeLongest")(function* (
  workspaceId: string,
  path: string
) {
  const db = yield* Db;

  const [subtree] = yield* db<{ longest: number }>`
    select max(length(w.path)) as longest from wiki_pages w
    where w.workspace_id = ${workspaceId} and w.deleted_at is null and (
      w.path = ${path}
      or starts_with(w.path, ${path}::text || '/')
    )
  `;

  return subtree?.longest ?? 0;
});

const prepareMove = Effect.fn("prepareMove")(function* (
  actor: Actor,
  workspaceId: string,
  from: string,
  to: string
) {
  const db = yield* Db;

  const [taken] = yield* db<{ path: string }>`
    select w.path from wiki_pages w
    where w.workspace_id = ${workspaceId} and w.deleted_at is null and (
      w.path = ${to}
      or starts_with(w.path, ${to}::text || '/')
    )
      and not (
        w.path = ${from}
        or starts_with(w.path, ${from}::text || '/')
      )
    limit 1
  `;

  if (taken !== undefined) {
    return yield* conflict("conflict", `${taken.path} already exists`);
  }

  const longest =
    (yield* subtreeLongest(workspaceId, from)) - from.length + to.length;

  if (longest > maxWikiPath) {
    return yield* invalid(
      `A page inside would get a ${longest}-character path; paths are limited to ${maxWikiPath} characters`
    );
  }

  return yield* ensureParents(actor, workspaceId, to);
});

export const movePage = Effect.fn("movePage")(function* (
  actor: Actor,
  pageId: string,
  { path, sortKey }: MovePage
) {
  const { workspaceId } = yield* findPageById(actor, pageId);

  return yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* lockTree(workspaceId);

      const [page] = yield* db<{ path: string; sortKey: string }>`
        select path, sort_key as "sortKey" from wiki_pages
        where id = ${pageId} and deleted_at is null
        for update
      `;

      if (page === undefined) {
        return yield* notFound("Wiki page");
      }

      if (path.startsWith(`${page.path}/`)) {
        return yield* invalid("A page cannot move into its own subtree");
      }

      const moves = path !== page.path;

      if (moves) {
        yield* prepareMove(actor, workspaceId, page.path, path);
      }

      const nextKey =
        sortKey ??
        (parentOf(path) === parentOf(page.path)
          ? page.sortKey
          : yield* lastSortKey(workspaceId, parentOf(path)));

      if (moves || nextKey !== page.sortKey) {
        yield* db`
          update wiki_pages w set path = ${path} || substr(w.path, ${page.path.length + 1})
          where w.workspace_id = ${workspaceId} and w.deleted_at is null and (
            w.path = ${page.path}
            or starts_with(w.path, ${page.path}::text || '/')
          )
        `;
        yield* db`update wiki_pages set sort_key = ${nextKey} where id = ${pageId}`;
        yield* Db.afterCommit(pageChanged(workspaceId, pageId));
      }

      return yield* selectPage(pageId);
    })
  );
});

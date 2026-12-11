import { Effect } from "effect";

import type { Actor } from "~/contract/auth";
import { invalid, notFound } from "~/contract/errors";
import { maxWikiPath } from "~/contract/wiki";
import { isUuid, workspaceRole } from "~/server/access";
import { Db, sql } from "~/server/db/db";
import { parentOf, restoredSuffix } from "~/server/wiki/paths";
import { findByPath, findPageById, selectPage } from "~/server/wiki/read";
import {
  ensureParents,
  lastSortKey,
  lockTree,
  pageChanged,
} from "~/server/wiki/tree";

const trashSubtree = Effect.fn("trashSubtree")(function* (
  actor: Actor,
  page: { id: string; workspaceId: string }
) {
  yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* lockTree(page.workspaceId);

      const [root] = yield* db<{ path: string }>`
        select path from wiki_pages
        where id = ${page.id} and deleted_at is null
      `;

      if (root === undefined) {
        return yield* notFound("Wiki page");
      }

      const trashed = yield* db<{ id: string }>`
        update wiki_pages w set
          deleted_at = now(),
          deleted_by = ${actor.userId},
          deleted_with = case when w.id = ${page.id} then null else ${page.id}::uuid end
        where w.workspace_id = ${page.workspaceId} and w.deleted_at is null and (
          w.path = ${root.path}
          or starts_with(w.path, ${root.path}::text || '/')
        )
        returning w.id
      `;

      return yield* Db.afterCommit(
        Effect.forEach(trashed, ({ id }) => pageChanged(page.workspaceId, id), {
          discard: true,
        })
      );
    })
  );
});

export const deletePage = Effect.fn("deletePage")(function* (
  actor: Actor,
  slug: string,
  path: string
) {
  yield* trashSubtree(actor, yield* findByPath(actor, slug, path));
});

export const deletePageById = Effect.fn("deletePageById")(function* (
  actor: Actor,
  id: string
) {
  yield* trashSubtree(actor, yield* findPageById(actor, id));
});

const trashedPage = "Wiki page in the trash";

export const findTrashedPage = Effect.fn("findTrashedPage")(function* (
  actor: Actor,
  id: string,
  root: boolean
) {
  const db = yield* Db;

  const [page] = isUuid(id)
    ? yield* db<{ id: string; workspaceId: string }>`
        select id, workspace_id as "workspaceId" from wiki_pages
        where id = ${id} and deleted_at is not null
          and (not ${root} or deleted_with is null)
      `
    : [];

  const role =
    page === undefined ? null : yield* workspaceRole(actor, page.workspaceId);

  if (page === undefined || role === null) {
    return yield* notFound(trashedPage);
  }

  return { ...page, role };
});

const freePath = Effect.fn("freePath")(function* (
  workspaceId: string,
  { inside, path }: { inside: number; path: string }
) {
  const db = yield* Db;
  const segmentStart = path.lastIndexOf("/") + 1;

  for (let attempt = 1; ; attempt += 1) {
    const suffix = restoredSuffix(attempt);
    const room = maxWikiPath - inside - suffix.length;

    if (room <= segmentStart) {
      return yield* invalid(
        `${path} is taken and a restored copy would exceed ${maxWikiPath} characters; move the page that took it first`
      );
    }

    const candidate = path.slice(0, room) + suffix;

    const [taken] = yield* db<{ path: string }>`
      select w.path from wiki_pages w
      where w.workspace_id = ${workspaceId} and w.deleted_at is null and (
        w.path = ${candidate}
        or starts_with(w.path, ${candidate}::text || '/')
      )
      limit 1
    `;

    if (taken === undefined) {
      return candidate;
    }
  }
});

export const restorePage = Effect.fn("restorePage")(function* (
  actor: Actor,
  pageId: string
) {
  const { workspaceId } = yield* findTrashedPage(actor, pageId, false);

  yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* lockTree(workspaceId);

      const [node] = yield* db<{
        batch: string;
        path: string;
        sortKey: string;
      }>`
        select path, sort_key as "sortKey", coalesce(deleted_with, id) as batch
        from wiki_pages
        where id = ${pageId} and deleted_at is not null
        for update
      `;

      if (node === undefined) {
        return yield* notFound(trashedPage);
      }

      const restored = sql`
        (w.id = ${node.batch} or w.deleted_with = ${node.batch})
        and (w.path = ${node.path} or starts_with(w.path, ${node.path}::text || '/'))
      `;

      const [subtree] = yield* db<{ longest: number }>`
        select max(length(w.path)) as longest from wiki_pages w
        where ${restored}
      `;

      const path = yield* freePath(workspaceId, {
        inside: (subtree?.longest ?? node.path.length) - node.path.length,
        path: node.path,
      });

      yield* ensureParents(actor, workspaceId, path);

      const sortKey =
        path === node.path
          ? node.sortKey
          : yield* lastSortKey(workspaceId, parentOf(path));

      yield* db`
        update wiki_pages w set
          path = ${path} || substr(w.path, ${node.path.length + 1}),
          deleted_at = null, deleted_by = null, deleted_with = null
        where ${restored}
      `;
      yield* db`update wiki_pages set sort_key = ${sortKey} where id = ${pageId}`;

      return yield* Db.afterCommit(pageChanged(workspaceId, pageId));
    })
  );

  return yield* selectPage(pageId);
});

import { Effect } from "effect";

import type { Actor } from "~/contract/auth";
import { notFound } from "~/contract/errors";
import type {
  WikiPage,
  WikiPageSummary,
  WikiRevision,
  WikiRevisionSummary,
} from "~/contract/wiki";
import {
  isUuid,
  requireWorkspace,
  userRef,
  workspaceRole,
} from "~/server/access";
import { Db, jsonDates, sql } from "~/server/db/db";

export const summaryColumns = sql`
  w.id, w.kind, w.path, w.revision, w.sort_key as "sortKey", w.title,
  w.updated_at as "updatedAt", ${userRef} as "updatedBy"
`;

export const selectPage = Effect.fn("selectPage")(function* (id: string) {
  const db = yield* Db;

  const [page] = yield* db<WikiPage>`
    select ${summaryColumns}, w.body_md as body, w.created_at as "createdAt",
      s.slug as "workspaceSlug"
    from wiki_pages w
    join users u on u.id = w.updated_by
    join workspaces s on s.id = w.workspace_id
    where w.id = ${id}
  `;

  if (page === undefined) {
    return yield* notFound("Wiki page");
  }

  return jsonDates(page);
});

export const listPages = Effect.fn("listPages")(function* (
  actor: Actor,
  slug: string,
  prefix: string
) {
  const workspace = yield* requireWorkspace(actor, slug);
  const db = yield* Db;

  const pages = yield* db<WikiPageSummary>`
    select ${summaryColumns} from wiki_pages w
    join users u on u.id = w.updated_by
    where w.workspace_id = ${workspace.id} and w.deleted_at is null
      and starts_with(w.path, ${prefix.toLowerCase()})
    order by w.path
  `;

  return pages.map(jsonDates);
});

export const findByPath = Effect.fn("findByPath")(function* (
  actor: Actor,
  slug: string,
  path: string
) {
  const workspace = yield* requireWorkspace(actor, slug);
  const db = yield* Db;

  const [page] = yield* db<{ id: string; path: string }>`
    select id, path from wiki_pages
    where workspace_id = ${workspace.id} and path = ${path.toLowerCase()}
      and deleted_at is null
  `;

  if (page === undefined) {
    return yield* notFound(`Wiki page ${path.toLowerCase()}`);
  }

  return { ...page, workspaceId: workspace.id };
});

export const getPage = Effect.fn("getPage")(function* (
  actor: Actor,
  slug: string,
  path: string
) {
  const page = yield* findByPath(actor, slug, path);

  return yield* selectPage(page.id);
});

export const findPageById = Effect.fn("findPageById")(function* (
  actor: Actor,
  id: string
) {
  const db = yield* Db;

  const [page] = isUuid(id)
    ? yield* db<{ id: string; workspaceId: string }>`
        select id, workspace_id as "workspaceId"
        from wiki_pages where id = ${id} and deleted_at is null
      `
    : [];

  const role =
    page === undefined ? null : yield* workspaceRole(actor, page.workspaceId);

  if (page === undefined || role === null) {
    return yield* notFound("Wiki page");
  }

  return page;
});

export const getPageById = Effect.fn("getPageById")(function* (
  actor: Actor,
  id: string
) {
  const page = yield* findPageById(actor, id);

  return yield* selectPage(page.id);
});

const revisionColumns = sql`
  r.revision, r.title, r.created_at as "createdAt",
  r.updated_at as "updatedAt", r.via_token_id is not null as "viaApi",
  ${userRef} as author
`;

export const listRevisions = Effect.fn("listRevisions")(function* (
  actor: Actor,
  pageId: string
) {
  const page = yield* findPageById(actor, pageId);
  const db = yield* Db;

  const revisions = yield* db<WikiRevisionSummary>`
    select ${revisionColumns}
    from wiki_revisions r join users u on u.id = r.author_id
    where r.page_id = ${page.id}
    order by r.revision desc
  `;

  return revisions.map(jsonDates);
});

export const getRevision = Effect.fn("getRevision")(function* (
  actor: Actor,
  pageId: string,
  revision: number
) {
  const page = yield* findPageById(actor, pageId);
  const db = yield* Db;

  const [row] = yield* db<WikiRevision>`
    select ${revisionColumns}, r.body_md as body
    from wiki_revisions r join users u on u.id = r.author_id
    where r.page_id = ${page.id} and r.revision = ${revision}
  `;

  if (row === undefined) {
    return yield* notFound("Revision");
  }

  return jsonDates(row);
});

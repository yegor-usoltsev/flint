import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import type { Actor } from "~/contract/auth";
import { conflict, notFound } from "~/contract/errors";
import type { Trash, TrashedIssue, TrashedPage } from "~/contract/trash";
import { requireRole, requireWorkspace, userRef } from "~/server/access";
import { deleteStoredObjects } from "~/server/bridge";
import { Config } from "~/server/config";
import { Db, jsonDates, sql } from "~/server/db/db";
import { withActor } from "~/server/http/actor";
import type { GroupLayer } from "~/server/http/actor";
import { findIssue } from "~/server/issues/read";
import { Realtime } from "~/server/realtime/hub";
import { findTrashedPage, pageChanged } from "~/server/wiki/write";

const deletedBy = sql`
  case when u.id is null then null else ${userRef} end as "deletedBy"
`;

export const listTrash = Effect.fn("listTrash")(function* (
  actor: Actor,
  slug: string
) {
  const workspace = yield* requireWorkspace(actor, slug);
  const db = yield* Db;
  const { trashRetentionDays } = yield* Config;

  const issues = yield* db<TrashedIssue>`
    select i.id, p.key || '-' || i.number as key, i.title,
      i.project_id as "projectId", i.deleted_at as "deletedAt",
      i.deleted_at + make_interval(days => ${trashRetentionDays}) as "purgeAt",
      ${deletedBy}
    from issues i
    join projects p on p.id = i.project_id
    left join users u on u.id = i.deleted_by
    where p.workspace_id = ${workspace.id} and i.deleted_at is not null
    order by i.deleted_at desc, i.id
  `;

  const pages = yield* db<TrashedPage>`
    select w.id, w.kind, w.path, w.title, w.deleted_at as "deletedAt",
      w.deleted_at + make_interval(days => ${trashRetentionDays}) as "purgeAt",
      (select count(*)::int from wiki_pages d where d.deleted_with = w.id)
        as "descendants",
      ${deletedBy}
    from wiki_pages w
    left join users u on u.id = w.deleted_by
    where w.workspace_id = ${workspace.id}
      and w.deleted_at is not null and w.deleted_with is null
    order by w.deleted_at desc, w.id
  `;

  return {
    issues: issues.map(jsonDates),
    pages: pages.map(jsonDates),
  } satisfies Trash;
});

interface Purged {
  items: { id: string; projectId: string | null; workspaceId: string }[];
  storageKeys: string[];
}

const announce = (entity: "issue" | "wiki", items: Purged["items"]) =>
  Effect.forEach(
    items,
    ({ id, projectId, workspaceId }) =>
      Realtime.publish(workspaceId, { entity, id, projectId }),
    { discard: true }
  );

const afterPurge = (entity: "issue" | "wiki", purged: Purged | undefined) =>
  Db.afterCommit(
    Effect.andThen(
      deleteStoredObjects(purged?.storageKeys ?? []),
      announce(entity, purged?.items ?? [])
    )
  );

const deleteIssues = Effect.fn("deleteIssues")(function* (
  ids: readonly string[] | null,
  before: Date | null
) {
  const db = yield* Db;

  const [row] = yield* db<Purged>`
    with purged as (
      delete from issues i
      where i.deleted_at is not null
        and (${ids === null}::boolean or i.id = any(${sql.array([...(ids ?? [])], "uuid")}))
        and (${before}::timestamptz is null or i.deleted_at < ${before}::timestamptz)
      returning i.id, i.project_id
    )
    select coalesce(json_agg(json_build_object(
        'id', purged.id, 'projectId', purged.project_id,
        'workspaceId', p.workspace_id
      )) filter (where purged.id is not null), '[]') as items,
      array(
        select a.storage_key from attachments a
        where a.issue_id in (select id from purged)
      ) as "storageKeys"
    from purged left join projects p on p.id = purged.project_id
  `;

  yield* afterPurge("issue", row);

  return row?.items.length ?? 0;
}, Db.transaction);

export const purgeIssue = Effect.fn("purgeIssue")(function* (
  actor: Actor,
  key: string
) {
  const issue = yield* findIssue(actor, key);

  yield* requireRole(issue.role, "admin");

  if ((yield* deleteIssues([issue.id], null)) === 0) {
    yield* conflict("not_deleted", `${key.toUpperCase()} is not in the trash`);
  }
});

const trashedPage = "Wiki page in the trash";

export const purgePage = Effect.fn("purgePage")(function* (
  actor: Actor,
  pageId: string
) {
  const page = yield* findTrashedPage(actor, pageId, true);

  yield* requireRole(page.role, "admin");

  const db = yield* Db;

  const [purged] = yield* db<{ count: number; storageKeys: string[] }>`
    with purged as (
      delete from wiki_pages
      where id = ${pageId} and deleted_at is not null and deleted_with is null
      returning id
    )
    select (select count(*)::int from purged) as count,
      array(
        select a.storage_key from attachments a
        join wiki_pages w on w.id = a.wiki_page_id
        where w.id in (select id from purged)
          or w.deleted_with in (select id from purged)
      ) as "storageKeys"
  `;

  if (purged?.count !== 1) {
    return yield* notFound(trashedPage);
  }

  return yield* Db.afterCommit(
    Effect.andThen(
      deleteStoredObjects(purged.storageKeys),
      pageChanged(page.workspaceId, pageId)
    )
  );
}, Db.transaction);

const deletePages = Effect.fn("deletePages")(function* (cutoff: Date) {
  const db = yield* Db;

  const [pages] = yield* db<Purged>`
    with purged as (
      delete from wiki_pages
      where deleted_at < ${cutoff} and deleted_with is null
      returning id, workspace_id
    )
    select coalesce(json_agg(json_build_object(
        'id', purged.id, 'projectId', null, 'workspaceId', purged.workspace_id
      )), '[]') as items,
      array(
        select a.storage_key from attachments a
        join wiki_pages w on w.id = a.wiki_page_id
        where w.id in (select id from purged)
          or w.deleted_with in (select id from purged)
      ) as "storageKeys"
    from purged
  `;

  yield* afterPurge("wiki", pages);

  return pages?.items.length ?? 0;
}, Db.transaction);

export const purgeTrash = Effect.fn("purgeTrash")(function* (before?: Date) {
  const { trashRetentionDays } = yield* Config;

  const cutoff =
    before ?? new Date(Date.now() - trashRetentionDays * 24 * 60 * 60 * 1000);

  const issues = yield* deleteIssues(null, cutoff);
  const pages = yield* deletePages(cutoff);
  const result = { issues, pages };

  yield* Effect.logInfo("Trash purged", result);

  return result;
});

export const TrashHandlers: GroupLayer<"trash"> = HttpApiBuilder.group(
  FlintApi,
  "trash",
  (handlers) =>
    handlers
      .handle("list", ({ params }) =>
        withActor((actor) => listTrash(actor, params.slug))
      )
      .handle("purgeIssue", ({ params }) =>
        withActor((actor) => purgeIssue(actor, params.issueKey))
      )
      .handle("purgePage", ({ params }) =>
        withActor((actor) => purgePage(actor, params.pageId))
      )
);

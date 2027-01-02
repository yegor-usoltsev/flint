import { Effect } from "effect";

import { invalid } from "~/contract/errors";
import type { IssueField, IssueSummary, UpdateIssue } from "~/contract/issues";
import { Db, jsonDates, sql } from "~/server/db/db";
import type { EventInput } from "~/server/issues/events";
import { summaryColumns } from "~/server/issues/read";
import { Realtime } from "~/server/realtime/hub";

type RelationChanges = Pick<
  UpdateIssue,
  "addBlockedByIds" | "parentId" | "removeBlockedByIds"
>;

interface Target {
  id: string;
  workspaceId: string;
}

// Two writes that each add one half of a cycle would not see each other, so a workspace changes its relations one at a time. Take this lock before the row of an issue: a new relation also locks the issue it points to.
export const lockRelations = Effect.fnUntraced(function* (
  workspaceId: string,
  { addBlockedByIds = [], parentId = null }: RelationChanges
) {
  const db = yield* Db;

  if (addBlockedByIds.length > 0 || parentId !== null) {
    yield* db`
      select pg_advisory_xact_lock(hashtext('flint_relations'), hashtext(${workspaceId}))
    `;
  }
});

interface Related {
  id: string;
  key: string;
}

const findRelated = Effect.fnUntraced(function* (
  workspaceId: string,
  ids: readonly string[]
) {
  const db = yield* Db;
  const unique = [...new Set(ids)];

  const found =
    unique.length === 0
      ? []
      : yield* db<Related>`
          select i.id, p.key || '-' || i.number as key
          from issues i join projects p on p.id = i.project_id
          where p.workspace_id = ${workspaceId} and i.deleted_at is null
            and i.id = any(${sql.array(unique, "uuid")})
        `;

  if (found.length !== unique.length) {
    return yield* invalid("Related issue not found in this workspace");
  }

  return found;
});

const addBlockers = Effect.fnUntraced(function* (
  { id, workspaceId }: Target,
  blockerIds: readonly string[]
) {
  const db = yield* Db;
  const blockers = yield* findRelated(workspaceId, blockerIds);

  if (blockers.length === 0) {
    return [];
  }

  const added = yield* db<{ id: string }>`
    insert into issue_blockers ${sql(
      blockers.map((blocker) => ({ blocker_id: blocker.id, issue_id: id }))
    )}
    on conflict do nothing
    returning blocker_id as id
  `;

  const cycle = yield* db`
    with recursive waits_for(id) as (
      select blocker_id from issue_blockers where issue_id = ${id}
      union
      select b.blocker_id from issue_blockers b
      join waits_for w on w.id = b.issue_id
    )
    select 1 from waits_for where id = ${id}
  `;

  if (cycle.length > 0) {
    return yield* invalid(
      "An issue cannot block itself, directly or through other issues"
    );
  }

  const ids = new Set(added.map((row) => row.id));

  return blockers.filter((blocker) => ids.has(blocker.id));
});

const removeBlockers = Effect.fnUntraced(function* (
  { id }: Target,
  blockerIds: readonly string[]
) {
  const db = yield* Db;

  return blockerIds.length === 0
    ? []
    : yield* db<Related>`
        delete from issue_blockers b
        using issues i, projects p
        where b.issue_id = ${id} and i.id = b.blocker_id
          and p.id = i.project_id
          and b.blocker_id = any(${sql.array([...blockerIds], "uuid")})
        returning i.id, p.key || '-' || i.number as key
      `;
});

const setParent = Effect.fnUntraced(function* (
  { id, workspaceId }: Target,
  parentId: string | null
) {
  const db = yield* Db;

  const [before = null] = yield* db<Related>`
    select i.id, p.key || '-' || i.number as key
    from issues i join projects p on p.id = i.project_id
    where i.id = (select parent_id from issues where id = ${id})
  `;

  const [after = null] = yield* findRelated(
    workspaceId,
    parentId === null ? [] : [parentId]
  );

  if (before?.id === after?.id) {
    return null;
  }

  yield* db`
    update issues set parent_id = ${after?.id ?? null} where id = ${id}
  `;

  const cycle = yield* db`
    with recursive ancestors(id) as (
      select parent_id from issues where id = ${id}
      union
      select i.parent_id from issues i join ancestors a on a.id = i.id
    )
    select 1 from ancestors where id = ${id}
  `;

  if (cycle.length > 0) {
    return yield* invalid(
      "An issue cannot be its own parent, directly or through other issues"
    );
  }

  return { after, before };
});

export const writeRelations = Effect.fnUntraced(function* (
  target: Target,
  { addBlockedByIds = [], parentId, removeBlockedByIds = [] }: RelationChanges
) {
  const removed = yield* removeBlockers(target, removeBlockedByIds);
  const added = yield* addBlockers(target, addBlockedByIds);

  const parent =
    parentId === undefined ? null : yield* setParent(target, parentId);

  const events: EventInput[] = [
    ...removed.map(({ key }) => ({
      from: key,
      kind: "blocker_removed" as const,
    })),
    ...added.map(({ key }) => ({ kind: "blocker_added" as const, to: key })),
  ];

  if (parent !== null) {
    events.push({
      from: parent.before?.key ?? null,
      kind: "parent",
      to: parent.after?.key ?? null,
    });
  }

  const fields: IssueField[] = events.length === 0 ? [] : ["relations"];

  return {
    events,
    fields,
    unrelated: [...removed, parent?.before ?? null].flatMap((issue) =>
      issue === null ? [] : [issue.id]
    ),
  };
});

const shownByRelated = new Set<IssueField>(["relations", "status", "title"]);

export const announceRelated = Effect.fnUntraced(function* (
  { id, workspaceId }: Target,
  changed: readonly IssueField[],
  unrelated: readonly string[] = []
) {
  if (!changed.some((field) => shownByRelated.has(field))) {
    return;
  }

  const db = yield* Db;

  const related = yield* db<IssueSummary>`
    select ${summaryColumns}
    from issues i join projects p on p.id = i.project_id
    where i.deleted_at is null and (
      i.parent_id = ${id}
      or i.id = (select parent_id from issues where id = ${id})
      or i.id in (
        select blocker_id from issue_blockers where issue_id = ${id}
        union all
        select issue_id from issue_blockers where blocker_id = ${id}
      )
      or i.id = any(${sql.array([...unrelated], "uuid")})
    )
  `;

  yield* Db.afterCommit(
    Effect.forEach(
      related.map(jsonDates),
      (issue) =>
        Realtime.publish(workspaceId, {
          issue,
          entity: "issue",
          fields: ["relations"],
          id: issue.id,
          projectId: issue.projectId,
        }),
      { discard: true }
    )
  );
});

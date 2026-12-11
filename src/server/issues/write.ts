import { Effect } from "effect";
import { generateKeyBetween } from "fractional-indexing";

import type { Actor } from "~/contract/auth";
import { conflict, invalid, notFound } from "~/contract/errors";
import type {
  CreateIssue,
  Issue,
  IssueEventKind,
  IssueField,
  IssueSummary,
  UpdateIssue,
} from "~/contract/issues";
import type { StatusCategory } from "~/contract/schemas";
import { countChecklist } from "~/lib/checklist";
import { findProject, isInstanceAdmin } from "~/server/access";
import { Db, sql } from "~/server/db/db";
import { Embeddings } from "~/server/integrations/openrouter";
import { findIssue, selectIssue } from "~/server/issues/read";
import { Realtime } from "~/server/realtime/hub";

const findStatus = Effect.fn("findStatus")(function* (
  projectId: string,
  statusId: string | undefined
) {
  const db = yield* Db;

  const [status] = yield* db<{ category: StatusCategory; id: string }>`
    select id, category from statuses
    where project_id = ${projectId}
      and (${statusId ?? null}::uuid is null or id = ${statusId ?? null})
    order by case category when 'backlog' then 0 when 'unstarted' then 1 else 2 end,
      position
    limit 1
  `;

  if (status === undefined) {
    return yield* invalid("Status not found in this project");
  }

  return status;
});

const checkAssignee = Effect.fn("checkAssignee")(function* (
  workspaceId: string,
  assigneeId: string | null
) {
  const db = yield* Db;
  const admin = yield* isInstanceAdmin;

  const rows =
    assigneeId === null
      ? [{ id: "" }]
      : yield* db<{ id: string }>`
          select u.id from users u
          where u.id = ${assigneeId}
            and (${admin} or exists (
              select 1 from workspace_members m
              where m.user_id = u.id and m.workspace_id = ${workspaceId}
            ))
        `;

  if (rows.length === 0) {
    yield* invalid("Assignee is not a workspace member");
  }
});

const checkLabels = Effect.fn("checkLabels")(function* (
  workspaceId: string,
  labelIds: readonly string[]
) {
  const unique = [...new Set(labelIds)];

  if (unique.length === 0) {
    return unique;
  }

  const db = yield* Db;

  const [row] = yield* db<{ count: number }>`
    select count(*)::int as count from labels
    where workspace_id = ${workspaceId}
      and id = any(${sql.array(unique, "uuid")})
  `;

  if (row?.count !== unique.length) {
    return yield* invalid("Label not found in this workspace");
  }

  return unique;
});

const nextLabels = Effect.fn("nextLabels")(function* (
  workspaceId: string,
  current: readonly string[],
  changes: UpdateIssue
) {
  const { addLabelIds = [], labelIds, removeLabelIds = [] } = changes;

  if (labelIds !== undefined) {
    if (addLabelIds.length > 0 || removeLabelIds.length > 0) {
      return yield* invalid(
        "Send labelIds or addLabelIds and removeLabelIds, not both"
      );
    }

    return yield* checkLabels(workspaceId, labelIds);
  }

  const removed = new Set(removeLabelIds);

  if (addLabelIds.some((id) => removed.has(id))) {
    return yield* invalid("A label cannot be both added and removed");
  }

  const added = yield* checkLabels(workspaceId, addLabelIds);
  const kept = new Set(current.filter((id) => !removed.has(id)));

  return [...kept.union(new Set(added))];
});

const closedDates = (category: StatusCategory) => ({
  canceled_at: category === "canceled" ? new Date() : null,
  completed_at: category === "completed" ? new Date() : null,
});

export interface EventInput {
  from?: unknown;
  kind: IssueEventKind;
  to?: unknown;
}

export const recordEvents = Effect.fn("recordEvents")(function* (
  actor: Actor,
  issueId: string,
  events: readonly EventInput[]
) {
  if (events.length === 0) {
    return;
  }

  const db = yield* Db;

  const rows = events.map(({ from, kind, to }) => ({
    from_value: from,
    id: Bun.randomUUIDv7(),
    kind,
    to_value: to,
  }));

  yield* db`
    insert into issue_events (
      id, issue_id, actor_id, via_token_id, via_jev, kind, from_value, to_value
    )
    select e.id, ${issueId}, ${actor.userId}, ${actor.tokenId ?? null},
      ${actor.viaJev === true}, e.kind, e.from_value, e.to_value
    from jsonb_to_recordset(${rows}::jsonb)
      as e(id uuid, kind text, from_value jsonb, to_value jsonb)
  `;
});

const touchDescriptionEvent = Effect.fn("touchDescriptionEvent")(function* (
  actor: Actor,
  issueId: string
) {
  const db = yield* Db;

  const touched = yield* db<{ id: string }>`
    update issue_events set created_at = now()
    where id = (
      select id from issue_events where issue_id = ${issueId}
      order by created_at desc, id desc limit 1
    )
      and kind = 'description'
      and actor_id = ${actor.userId}
      and via_token_id is not distinct from ${actor.tokenId ?? null}::uuid
      and created_at > now() - interval '10 minutes'
    returning id
  `;

  return touched.length > 0;
});

const filePath =
  /\/files\/(?<id>[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\b/giu;

const fileIds = (markdown: string) => [
  ...new Set(
    [...markdown.matchAll(filePath)].map(
      (match) => match.groups?.["id"]?.toLowerCase() ?? ""
    )
  ),
];

const summaryOf = ({
  deletedAt: _deletedAt,
  description: _description,
  links: _links,
  ...summary
}: Issue): IssueSummary => summary;

export const createIssue = Effect.fn("createIssue")(function* (
  actor: Actor,
  projectKey: string,
  input: CreateIssue
) {
  const { project, workspaceId } = yield* findProject(actor, projectKey);
  const id = input.id ?? Bun.randomUUIDv7();
  const description = input.description ?? "";
  const assigneeId = input.assigneeId ?? null;

  return yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;
      const status = yield* findStatus(project.id, input.statusId);
      const labelIds = yield* checkLabels(workspaceId, input.labelIds ?? []);

      yield* checkAssignee(workspaceId, assigneeId);

      const [counter] = yield* db<{ number: number }>`
        update projects set issue_counter = issue_counter + 1
        where id = ${project.id}
        returning issue_counter as number
      `;

      const [first] = yield* db<{ sortKey: string | null }>`
        select min(sort_key) as "sortKey" from issues
        where project_id = ${project.id} and status_id = ${status.id}
      `;

      const checklist = countChecklist(description);
      const dates = closedDates(status.category);

      const inserted = yield* db<{ id: string }>`
        insert into issues (
          id, project_id, number, title, description_md, status_id, priority,
          assignee_id, creator_id, sort_key, checklist_done, checklist_total,
          completed_at, canceled_at
        ) values (
          ${id}, ${project.id}, ${counter?.number}, ${input.title},
          ${description}, ${status.id}, ${input.priority ?? 0},
          ${assigneeId}, ${actor.userId},
          ${input.sortKey ?? generateKeyBetween(null, first?.sortKey ?? null)},
          ${checklist.done}, ${checklist.total}, ${dates.completed_at},
          ${dates.canceled_at}
        )
        on conflict (id) do nothing
        returning id
      `;

      if (inserted.length === 0) {
        return yield* conflict("conflict", "An issue with this id exists");
      }

      if (labelIds.length > 0) {
        yield* db`
          insert into issue_labels ${sql(
            labelIds.map((labelId) => ({ issue_id: id, label_id: labelId }))
          )}
        `;
      }

      const files = fileIds(description);

      if (files.length > 0) {
        yield* db`
          update attachments a set issue_id = ${id}
          where a.id = any(${sql.array(files, "uuid")})
            and a.issue_id is null and a.wiki_page_id is null
            and a.workspace_id = ${workspaceId}
            and a.uploader_id = ${actor.userId}
            and not exists (
              select 1 from workspaces w where w.logo_attachment_id = a.id
            )
        `;
      }

      yield* recordEvents(actor, id, [{ kind: "created" }]);

      yield* Db.afterCommit(
        Effect.andThen(
          Realtime.publish(workspaceId, {
            actorId: actor.userId,
            entity: "issue",
            id,
            projectId: project.id,
          }),
          Embeddings.refreshLater("issue", id)
        )
      );

      return yield* selectIssue(id);
    })
  );
});

interface IssueRow {
  assigneeId: string | null;
  deletedAt: Date | null;
  description: string;
  labelIds: string[];
  priority: number;
  sortKey: string;
  statusId: string;
  title: string;
  version: number;
}

type Next = Omit<IssueRow, "deletedAt" | "version">;

export const lockIssue = Effect.fn("lockIssue")(function* (id: string) {
  const db = yield* Db;

  yield* db`select 1 from issues where id = ${id} for update`;

  const [row] = yield* db<IssueRow>`
    select title, description_md as description, status_id as "statusId",
      priority, assignee_id as "assigneeId", sort_key as "sortKey", version,
      deleted_at as "deletedAt",
      array(
        select label_id::text from issue_labels where issue_id = issues.id
      ) as "labelIds"
    from issues where id = ${id}
  `;

  if (row === undefined) {
    return yield* notFound("Issue");
  }

  return row;
});

const changeEvents = (row: IssueRow, next: Next) => {
  const events: EventInput[] = [];

  for (const kind of ["title", "priority"] as const) {
    if (row[kind] !== next[kind]) {
      events.push({ from: row[kind], kind, to: next[kind] });
    }
  }

  if (row.statusId !== next.statusId) {
    events.push({ from: row.statusId, kind: "status", to: next.statusId });
  }

  if (row.assigneeId !== next.assigneeId) {
    events.push({
      from: row.assigneeId,
      kind: "assignee",
      to: next.assigneeId,
    });
  }

  const before = new Set(row.labelIds);
  const after = new Set(next.labelIds);

  for (const labelId of after.difference(before)) {
    events.push({ kind: "label_added", to: labelId });
  }

  for (const labelId of before.difference(after)) {
    events.push({ from: labelId, kind: "label_removed" });
  }

  return events;
};

const changedFields = (row: IssueRow, next: Next): IssueField[] => [
  ...(row.title === next.title ? [] : (["title"] as const)),
  ...(row.priority === next.priority ? [] : (["priority"] as const)),
  ...(row.statusId === next.statusId ? [] : (["status"] as const)),
  ...(row.assigneeId === next.assigneeId ? [] : (["assignee"] as const)),
  ...(new Set(row.labelIds).symmetricDifference(new Set(next.labelIds)).size ===
  0
    ? []
    : (["labels"] as const)),
  ...(row.description === next.description ? [] : (["description"] as const)),
];

interface IssueColumns {
  assignee_id: string | null;
  canceled_at: Date | null;
  checklist_done: number;
  checklist_total: number;
  completed_at: Date | null;
  description_md: string;
  priority: number;
  sort_key: string;
  status_id: string;
  title: string;
}

const changedColumns = (
  row: IssueRow,
  next: Next,
  status: { category: StatusCategory; id: string } | null
) => {
  const columns: Partial<IssueColumns> = {};

  if (row.title !== next.title) {
    columns.title = next.title;
  }

  if (row.description !== next.description) {
    const checklist = countChecklist(next.description);

    columns.description_md = next.description;
    columns.checklist_done = checklist.done;
    columns.checklist_total = checklist.total;
  }

  if (status !== null) {
    Object.assign(columns, closedDates(status.category));
    columns.status_id = status.id;
  }

  if (row.priority !== next.priority) {
    columns.priority = next.priority;
  }

  if (row.assigneeId !== next.assigneeId) {
    columns.assignee_id = next.assigneeId;
  }

  if (row.sortKey !== next.sortKey) {
    columns.sort_key = next.sortKey;
  }

  return columns;
};

const writeLabels = Effect.fn("writeLabels")(function* (
  issueId: string,
  labelIds: readonly string[]
) {
  const db = yield* Db;

  yield* db`delete from issue_labels where issue_id = ${issueId}`;

  if (labelIds.length > 0) {
    yield* db`
      insert into issue_labels ${sql(
        labelIds.map((labelId) => ({ issue_id: issueId, label_id: labelId }))
      )}
    `;
  }
});

export const updateIssue = Effect.fn("updateIssue")(function* (
  actor: Actor,
  key: string,
  changes: UpdateIssue
) {
  const issue = yield* findIssue(actor, key);

  return yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;
      const row = yield* lockIssue(issue.id);

      if (changes.version !== undefined && changes.version !== row.version) {
        return yield* conflict(
          "conflict",
          `${key.toUpperCase()} changed since version ${changes.version}`,
          yield* selectIssue(issue.id)
        );
      }

      if (row.deletedAt !== null) {
        return yield* conflict(
          "deleted",
          `${key.toUpperCase()} is deleted`,
          yield* selectIssue(issue.id)
        );
      }

      const next: Next = {
        assigneeId:
          changes.assigneeId === undefined
            ? row.assigneeId
            : changes.assigneeId,
        description: changes.description ?? row.description,
        labelIds: yield* nextLabels(issue.workspaceId, row.labelIds, changes),
        priority: changes.priority ?? row.priority,
        sortKey: changes.sortKey ?? row.sortKey,
        statusId: changes.statusId ?? row.statusId,
        title: changes.title ?? row.title,
      };

      const events = changeEvents(row, next);
      const descriptionChanged = row.description !== next.description;

      if (
        events.length === 0 &&
        !descriptionChanged &&
        row.sortKey === next.sortKey
      ) {
        return yield* selectIssue(issue.id);
      }

      if (row.assigneeId !== next.assigneeId) {
        yield* checkAssignee(issue.workspaceId, next.assigneeId);
      }

      const status =
        row.statusId === next.statusId
          ? null
          : yield* findStatus(issue.projectId, next.statusId);

      const columns = changedColumns(row, next, status);

      yield* db`
        update issues set version = version + 1, updated_at = now()
          ${Object.keys(columns).length === 0 ? sql`` : sql`, ${sql(columns)}`}
        where id = ${issue.id}
      `;

      if (events.some(({ kind }) => kind.startsWith("label_"))) {
        yield* writeLabels(issue.id, next.labelIds);
      }

      if (
        descriptionChanged &&
        !(yield* touchDescriptionEvent(actor, issue.id))
      ) {
        events.push({ kind: "description" });
      }

      yield* recordEvents(actor, issue.id, events);

      const updated = yield* selectIssue(issue.id);

      yield* Db.afterCommit(
        Effect.andThen(
          Realtime.publish(issue.workspaceId, {
            actorId: actor.userId,
            entity: "issue",
            fields: changedFields(row, next),
            id: issue.id,
            issue: summaryOf(updated),
            projectId: issue.projectId,
          }),
          Embeddings.refreshLater("issue", issue.id)
        )
      );

      return updated;
    })
  );
});

const setDeleted = Effect.fn("setDeleted")(function* (
  actor: Actor,
  key: string,
  deleted: boolean
) {
  const issue = yield* findIssue(actor, key);

  return yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;
      const row = yield* lockIssue(issue.id);

      if (deleted && row.deletedAt !== null) {
        return yield* conflict(
          "deleted",
          `${key.toUpperCase()} is already deleted`,
          yield* selectIssue(issue.id)
        );
      }

      if (!deleted && row.deletedAt === null) {
        return yield* selectIssue(issue.id);
      }

      yield* db`
        update issues set
          deleted_at = ${deleted ? new Date() : null},
          deleted_by = ${deleted ? actor.userId : null},
          version = version + 1,
          updated_at = now()
        where id = ${issue.id}
      `;

      yield* recordEvents(actor, issue.id, [
        { kind: deleted ? "deleted" : "restored" },
      ]);

      yield* Db.afterCommit(
        Realtime.publish(issue.workspaceId, {
          entity: "issue",
          id: issue.id,
          projectId: issue.projectId,
        })
      );

      return yield* selectIssue(issue.id);
    })
  );
});

export const deleteIssue = (actor: Actor, key: string) =>
  setDeleted(actor, key, true);

export const restoreIssue = (actor: Actor, key: string) =>
  setDeleted(actor, key, false);

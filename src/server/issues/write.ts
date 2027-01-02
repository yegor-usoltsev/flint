import { Effect } from "effect";
import { generateKeyBetween } from "fractional-indexing";

import type { Actor } from "~/contract/auth";
import { conflict, notFound } from "~/contract/errors";
import type { CreateIssue, UpdateIssue } from "~/contract/issues";
import { countChecklist } from "~/lib/checklist";
import { findProject } from "~/server/access";
import { Db, sql } from "~/server/db/db";
import { Embeddings } from "~/server/integrations/openrouter";
import {
  changedColumns,
  changedFields,
  changeEvents,
  closedDates,
  summaryOf,
} from "~/server/issues/changes";
import type { IssueRow, Next } from "~/server/issues/changes";
import { recordEvents, touchDescriptionEvent } from "~/server/issues/events";
import { findIssue, selectIssue } from "~/server/issues/read";
import {
  announceRelated,
  lockRelations,
  writeRelations,
} from "~/server/issues/relations";
import {
  checkAssignee,
  checkLabels,
  findStatus,
  nextLabels,
} from "~/server/issues/validate";
import { Realtime } from "~/server/realtime/hub";

const filePath =
  /\/files\/(?<id>[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\b/giu;

const fileIds = (markdown: string) => [
  ...new Set(
    [...markdown.matchAll(filePath)].map(
      (match) => match.groups?.["id"]?.toLowerCase() ?? ""
    )
  ),
];

export const createIssue = Effect.fn("createIssue")(function* (
  actor: Actor,
  projectKey: string,
  input: CreateIssue
) {
  const { project, workspaceId } = yield* findProject(actor, projectKey);
  const id = input.id ?? Bun.randomUUIDv7();
  const description = input.description ?? "";
  const assigneeId = input.assigneeId ?? null;

  const relations = {
    addBlockedByIds: input.blockedByIds ?? [],
    parentId: input.parentId ?? null,
  };

  return yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* lockRelations(workspaceId, relations);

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

      const { fields } = yield* writeRelations({ id, workspaceId }, relations);

      yield* recordEvents(actor, id, [{ kind: "created" }]);

      yield* Db.afterCommit(
        Effect.andThen(
          Realtime.publish(workspaceId, {
            id,
            actorId: actor.userId,
            entity: "issue",
            projectId: project.id,
          }),
          Embeddings.refreshLater("issue", id)
        )
      );

      yield* announceRelated({ id, workspaceId }, fields);

      return yield* selectIssue(id);
    })
  );
});

export const lockIssue = Effect.fnUntraced(function* (id: string) {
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

const writeLabels = Effect.fnUntraced(function* (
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

      yield* lockRelations(issue.workspaceId, changes);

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

      const relations = yield* writeRelations(issue, changes);
      const events = [...changeEvents(row, next), ...relations.events];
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

      const fields = [...changedFields(row, next), ...relations.fields];

      yield* Db.afterCommit(
        Effect.andThen(
          Realtime.publish(issue.workspaceId, {
            fields,
            actorId: actor.userId,
            entity: "issue",
            id: issue.id,
            issue: summaryOf(updated),
            projectId: issue.projectId,
          }),
          Embeddings.refreshLater("issue", issue.id)
        )
      );

      yield* announceRelated(issue, fields, relations.unrelated);

      return updated;
    })
  );
});

const setDeleted = Effect.fnUntraced(function* (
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

      yield* announceRelated(issue, ["relations"]);

      return yield* selectIssue(issue.id);
    })
  );
});

export const deleteIssue = (actor: Actor, key: string) =>
  setDeleted(actor, key, true);

export const restoreIssue = (actor: Actor, key: string) =>
  setDeleted(actor, key, false);

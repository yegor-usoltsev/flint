import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import type { Actor } from "~/contract/auth";
import { conflict, notFound } from "~/contract/errors";
import type {
  CreateLabel,
  Label,
  LabelSummary,
  UpdateLabel,
} from "~/contract/labels";
import { isUuid, requireWorkspace, workspaceRole } from "~/server/access";
import { Db, onUniqueViolation, sql } from "~/server/db/db";
import { withActor } from "~/server/http/actor";
import type { GroupLayer } from "~/server/http/actor";
import { moveAfter } from "~/server/order";
import { Realtime } from "~/server/realtime/hub";

const nameTaken = (name: string) =>
  conflict("conflict", `Label “${name}” exists`);

const findLabel = Effect.fn("findLabel")(function* (actor: Actor, id: string) {
  const db = yield* Db;

  const [label] = isUuid(id)
    ? yield* db<{ workspaceId: string }>`
        select workspace_id as "workspaceId" from labels where id = ${id}
      `
    : [];

  const role =
    label === undefined ? null : yield* workspaceRole(actor, label.workspaceId);

  if (label === undefined || role === null) {
    return yield* notFound("Label");
  }

  return label.workspaceId;
});

const labelChanged = (workspaceId: string, id: string) =>
  Realtime.publish(workspaceId, { id, entity: "label", projectId: null });

export const listLabels = Effect.fn("listLabels")(function* (
  actor: Actor,
  slug: string,
  counts: boolean
) {
  const workspace = yield* requireWorkspace(actor, slug);
  const db = yield* Db;

  return yield* db<LabelSummary>`
    select l.id, l.name, l.color
      ${
        counts
          ? sql`, (
              select count(*)::int from issue_labels il
              join issues i on i.id = il.issue_id
              where il.label_id = l.id and i.deleted_at is null
            ) as "issueCount"`
          : sql``
      }
    from labels l
    where l.workspace_id = ${workspace.id}
    order by l.position, l.created_at, l.id
  `;
});

export const createLabel = Effect.fn("createLabel")(function* (
  actor: Actor,
  slug: string,
  { color, name }: CreateLabel
) {
  const workspace = yield* requireWorkspace(actor, slug);

  return yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      const [label] = yield* db<Label>`
        insert into labels (id, workspace_id, name, color, position)
        values (
          ${Bun.randomUUIDv7()}, ${workspace.id}, ${name}, ${color},
          (
            select coalesce(max(position) + 1, 0) from labels
            where workspace_id = ${workspace.id}
          )
        )
        on conflict (workspace_id, lower(name)) do nothing
        returning id, name, color
      `;

      if (label === undefined) {
        return yield* nameTaken(name);
      }

      yield* Db.afterCommit(labelChanged(workspace.id, label.id));

      return label;
    })
  );
});

export const updateLabel = Effect.fn("updateLabel")(function* (
  actor: Actor,
  id: string,
  changes: UpdateLabel
) {
  const workspaceId = yield* findLabel(actor, id);

  return yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      if (changes.after !== undefined) {
        yield* moveAfter("labels", workspaceId, id, changes.after);
      }

      const [row] = yield* db<Label>`
        update labels set
          name = coalesce(${changes.name ?? null}, name),
          color = coalesce(${changes.color ?? null}, color)
        where id = ${id}
        returning id, name, color
      `;

      if (row === undefined) {
        return yield* notFound("Label");
      }

      yield* Db.afterCommit(labelChanged(workspaceId, id));

      return row;
    })
  ).pipe(onUniqueViolation(() => nameTaken(changes.name ?? "")));
});

export const deleteLabel = Effect.fn("deleteLabel")(function* (
  actor: Actor,
  id: string
) {
  const workspaceId = yield* findLabel(actor, id);

  yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      const issues = yield* db<{ id: string; projectId: string }>`
        update issues i set version = version + 1, updated_at = now()
        from issue_labels l
        where l.label_id = ${id} and l.issue_id = i.id
        returning i.id, i.project_id as "projectId"
      `;

      yield* db`
        insert into issue_events (
          id, issue_id, actor_id, via_token_id, kind, from_value
        )
        select e.id, e.issue_id, ${actor.userId}, ${actor.tokenId ?? null},
          'label_removed', to_jsonb(${id}::text)
        from jsonb_to_recordset(${issues.map((issue) => ({
          id: Bun.randomUUIDv7(),
          issue_id: issue.id,
        }))}::jsonb) as e(id uuid, issue_id uuid)
      `;
      yield* db`delete from labels where id = ${id}`;

      yield* Db.afterCommit(
        Effect.andThen(
          labelChanged(workspaceId, id),
          Effect.forEach(
            issues,
            (issue) =>
              Realtime.publish(workspaceId, {
                entity: "issue",
                id: issue.id,
                projectId: issue.projectId,
              }),
            { discard: true }
          )
        )
      );
    })
  );
});

export const LabelsHandlers: GroupLayer<"labels"> = HttpApiBuilder.group(
  FlintApi,
  "labels",
  (handlers) =>
    handlers
      .handle("list", ({ params, query }) =>
        withActor((actor) =>
          listLabels(actor, params.slug, query.counts ?? true)
        )
      )
      .handle("create", ({ params, payload }) =>
        withActor((actor) => createLabel(actor, params.slug, payload))
      )
      .handle("update", ({ params, payload }) =>
        withActor((actor) => updateLabel(actor, params.labelId, payload))
      )
      .handle("delete", ({ params }) =>
        withActor((actor) => deleteLabel(actor, params.labelId))
      )
);

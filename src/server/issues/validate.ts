import { Effect } from "effect";

import { invalid } from "~/contract/errors";
import type { UpdateIssue } from "~/contract/issues";
import type { StatusCategory } from "~/contract/schemas";
import { isInstanceAdmin } from "~/server/access";
import { Db, sql } from "~/server/db/db";

export const findStatus = Effect.fn("findStatus")(function* (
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

export const checkAssignee = Effect.fn("checkAssignee")(function* (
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

export const checkLabels = Effect.fn("checkLabels")(function* (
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

export const nextLabels = Effect.fn("nextLabels")(function* (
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

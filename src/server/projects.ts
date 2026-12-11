import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import type { Actor } from "~/contract/auth";
import { conflict } from "~/contract/errors";
import type {
  CreateProject,
  ProjectDetail,
  ProjectSummary,
  Status,
  UpdateProject,
} from "~/contract/projects";
import { findProject, requireRole, requireWorkspace } from "~/server/access";
import { deleteStoredObjects } from "~/server/bridge";
import { Db, jsonDates, sql } from "~/server/db/db";
import { withActor } from "~/server/http/actor";
import type { GroupLayer } from "~/server/http/actor";
import { moveAfter } from "~/server/order";
import { Realtime } from "~/server/realtime/hub";

const defaultStatuses = [
  { category: "backlog", color: "gray", name: "Backlog" },
  { category: "unstarted", color: "gray", name: "Todo" },
  { category: "started", color: "amber", name: "In Progress" },
  { category: "started", color: "green", name: "In Review" },
  { category: "completed", color: "indigo", name: "Done" },
  { category: "canceled", color: "gray", name: "Canceled" },
] as const;

const findStatuses = Effect.fn("findStatuses")(function* (projectId: string) {
  const db = yield* Db;

  return yield* db<Status>`
    select id, name, category, color, position from statuses
    where project_id = ${projectId}
    order by position
  `;
});

const projectChanged = (workspaceId: string, id: string) =>
  Realtime.publish(workspaceId, { entity: "project", id, projectId: id });

export const listProjects = Effect.fn("listProjects")(function* (
  actor: Actor,
  slug: string,
  counts: boolean
) {
  const workspace = yield* requireWorkspace(actor, slug);
  const db = yield* Db;

  const projects = yield* db<ProjectSummary>`
    select p.id, p.key, p.name, p.icon, p.color,
      ${workspace.slug} as "workspaceSlug", p.created_at as "createdAt"
      ${
        counts
          ? sql`, (
              select count(*)::int from issues i
              join statuses s on s.id = i.status_id
              where i.project_id = p.id and i.deleted_at is null
                and s.category not in ('completed', 'canceled')
            ) as "openIssues"`
          : sql``
      }
    from projects p where p.workspace_id = ${workspace.id}
    order by p.position, p.created_at, p.id
  `;

  return projects.map(jsonDates);
});

export const getProject = Effect.fn("getProject")(function* (
  actor: Actor,
  key: string
) {
  const { project } = yield* findProject(actor, key);

  return {
    ...project,
    statuses: yield* findStatuses(project.id),
  } satisfies ProjectDetail;
});

export const insertProject = Effect.fn("insertProject")(function* (
  workspaceId: string,
  { color, icon = "box", key, name }: CreateProject
) {
  const db = yield* Db;
  const id = Bun.randomUUIDv7();

  const inserted = yield* db<{ id: string }>`
    insert into projects (id, workspace_id, key, name, icon, color, position)
    values (
      ${id}, ${workspaceId}, ${key}, ${name}, ${icon}, ${color},
      (
        select coalesce(max(position) + 1, 0) from projects
        where workspace_id = ${workspaceId}
      )
    )
    on conflict (key) do nothing
    returning id
  `;

  if (inserted.length === 0) {
    return null;
  }

  yield* db`
    insert into statuses ${sql(
      defaultStatuses.map((status, position) => ({
        ...status,
        id: Bun.randomUUIDv7(),
        position,
        project_id: id,
      }))
    )}
  `;

  return id;
});

export const createProject = Effect.fn("createProject")(function* (
  actor: Actor,
  slug: string,
  project: CreateProject
) {
  const workspace = yield* requireWorkspace(actor, slug, "admin");

  const id = yield* Db.transaction(
    Effect.tap(insertProject(workspace.id, project), (inserted) =>
      inserted === null
        ? Effect.void
        : Db.afterCommit(projectChanged(workspace.id, inserted))
    )
  );

  if (id === null) {
    return yield* conflict("conflict", `Project key ${project.key} is taken`);
  }

  return yield* getProject(actor, project.key);
});

export const updateProject = Effect.fn("updateProject")(function* (
  actor: Actor,
  key: string,
  changes: UpdateProject
) {
  const { project, role, workspaceId } = yield* findProject(actor, key);

  yield* requireRole(role, "admin");

  yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      if (changes.after !== undefined) {
        const [after] =
          changes.after === null
            ? [null]
            : yield* db<{ id: string }>`
                select id from projects where key = ${changes.after.toUpperCase()}
              `;

        yield* moveAfter(
          "projects",
          workspaceId,
          project.id,
          after === null ? null : (after?.id ?? "")
        );
      }

      yield* db`
        update projects set
          name = coalesce(${changes.name ?? null}, name),
          color = coalesce(${changes.color ?? null}, color),
          icon = coalesce(${changes.icon ?? null}, icon),
          updated_at = now()
        where id = ${project.id}
      `;

      yield* Db.afterCommit(projectChanged(workspaceId, project.id));
    })
  );

  return yield* getProject(actor, key);
});

export const deleteProject = Effect.fn("deleteProject")(function* (
  actor: Actor,
  key: string
) {
  const { project, role, workspaceId } = yield* findProject(actor, key);

  yield* requireRole(role, "admin");

  yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      const rows = yield* db<{ storageKey: string }>`
        select a.storage_key as "storageKey"
        from attachments a join issues i on i.id = a.issue_id
        where i.project_id = ${project.id}
      `;

      yield* db`delete from projects where id = ${project.id}`;

      yield* Db.afterCommit(
        Effect.andThen(
          deleteStoredObjects(rows.map((row) => row.storageKey)),
          projectChanged(workspaceId, project.id)
        )
      );
    })
  );
});

export const ProjectsHandlers: GroupLayer<"projects"> = HttpApiBuilder.group(
  FlintApi,
  "projects",
  (handlers) =>
    handlers
      .handle("list", ({ params, query }) =>
        withActor((actor) =>
          listProjects(actor, params.slug, query.counts ?? true)
        )
      )
      .handle("create", ({ params, payload }) =>
        withActor((actor) => createProject(actor, params.slug, payload))
      )
      .handle("get", ({ params }) =>
        withActor((actor) => getProject(actor, params.key))
      )
      .handle("update", ({ params, payload }) =>
        withActor((actor) => updateProject(actor, params.key, payload))
      )
      .handle("delete", ({ params }) =>
        withActor((actor) => deleteProject(actor, params.key))
      )
);

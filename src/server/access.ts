import { Effect } from "effect";

import type { Actor } from "~/contract/auth";
import { forbidden, notFound } from "~/contract/errors";
import type { Role } from "~/contract/schemas";
import type { Workspace } from "~/lib/api-types";
import type { Color } from "~/lib/colors";
import type { ProjectIcon } from "~/lib/project-icons";
import { Config } from "~/server/config";
import { Db, sql } from "~/server/db/db";

const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu;

export const isUuid = (value: string) => uuid.test(value);

export const workspaceColumns = sql`
  w.id, w.slug, w.name, w.color,
  case when w.logo_attachment_id is null then null
    else '/files/' || w.logo_attachment_id end as "logoUrl"
`;

export const userRef = sql`
  json_build_object(
    'id', u.id, 'username', u.username, 'displayName', u.display_name,
    'avatarUrl', u.avatar_url
  )
`;

// oxlint-disable-next-line typescript/promise-function-async -- Returns an unexecuted Bun SQL fragment, which is thenable.
export const isInstanceAdmin = Effect.map(Config, (config) =>
  config.instanceAdmins.length === 0
    ? sql`u.is_instance_admin`
    : sql`lower(u.username) = any(${sql.array([...config.instanceAdmins], "text")})`
);

export const requireRole = (role: Role, required: Role) =>
  required === "admin" && role !== "admin"
    ? Effect.fail(forbidden("Only workspace admins can do this"))
    : Effect.void;

export const workspaceRole = Effect.fn("workspaceRole")(function* (
  actor: Actor,
  workspaceId: string
) {
  if (
    actor.workspaceIds !== undefined &&
    !actor.workspaceIds.includes(workspaceId)
  ) {
    return null;
  }

  const db = yield* Db;
  const admin = yield* isInstanceAdmin;

  const [row] = yield* db<{ role: Role | null }>`
    select case when ${admin} then 'admin' else m.role end as role
    from users u
    left join workspace_members m
      on m.user_id = u.id and m.workspace_id = ${workspaceId}
    where u.id = ${actor.userId}
  `;

  return row?.role ?? null;
});

export const requireWorkspace = Effect.fn("requireWorkspace")(function* (
  actor: Actor,
  slug: string,
  required: Role = "member"
) {
  const db = yield* Db;

  const [workspace] = yield* db<Omit<Workspace, "role">>`
    select ${workspaceColumns} from workspaces w where w.slug = ${slug}
  `;

  const role =
    workspace === undefined ? null : yield* workspaceRole(actor, workspace.id);

  if (workspace === undefined || role === null) {
    return yield* notFound("Workspace");
  }

  yield* requireRole(role, required);

  return { ...workspace, role } satisfies Workspace;
});

interface ProjectRow {
  color: Color;
  icon: ProjectIcon;
  id: string;
  key: string;
  name: string;
  workspaceId: string;
  workspaceSlug: string;
}

export const findProject = Effect.fn("findProject")(function* (
  actor: Actor,
  key: string
) {
  const db = yield* Db;

  const [project] = yield* db<ProjectRow>`
    select p.id, p.key, p.name, p.icon, p.color,
      p.workspace_id as "workspaceId",
      w.slug as "workspaceSlug"
    from projects p join workspaces w on w.id = p.workspace_id
    where p.key = ${key.toUpperCase()}
  `;

  const role =
    project === undefined
      ? null
      : yield* workspaceRole(actor, project.workspaceId);

  if (project === undefined || role === null) {
    return yield* notFound(`Project ${key.toUpperCase()}`);
  }

  const { workspaceId, ...rest } = project;

  return { project: rest, role, workspaceId };
});

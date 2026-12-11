import { Effect } from "effect";
import type { HttpServerRequest } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import type { Actor } from "~/contract/auth";
import { conflict, forbidden } from "~/contract/errors";
import type {
  CreateWorkspace,
  UpdateWorkspace,
  Workspace,
} from "~/contract/workspaces";
import {
  isInstanceAdmin,
  requireWorkspace,
  workspaceColumns,
} from "~/server/access";
import { uploadAttachment } from "~/server/attachments/upload";
import { Db, onUniqueViolation, sql } from "~/server/db/db";
import { addDemoData, insertDemoProject } from "~/server/demo-data";
import { withActor } from "~/server/http/actor";
import type { GroupLayer } from "~/server/http/actor";
import { Realtime } from "~/server/realtime/hub";
import { ObjectDeletions } from "~/server/storage/deletions";
import { Storage } from "~/server/storage/storage";

const defaultLabels = [
  { color: "red", name: "Bug" },
  { color: "purple", name: "Feature" },
  { color: "blue", name: "Improvement" },
] as const;

const slugTaken = (slug: string) =>
  conflict("conflict", `Slug “${slug}” is taken`);

const workspaceChanged = (id: string) =>
  Realtime.publish(id, { entity: "workspace", id, projectId: null });

export const listWorkspaces = Effect.fn("listWorkspaces")(function* (
  actor: Actor
) {
  const db = yield* Db;
  const admin = yield* isInstanceAdmin;

  return yield* db<Workspace>`
    select ${workspaceColumns},
      case when ${admin} then 'admin' else m.role end as role
    from workspaces w
    join users u on u.id = ${actor.userId}
    left join workspace_members m
      on m.workspace_id = w.id and m.user_id = u.id
    where (m.role is not null or ${admin})
      and (
        ${actor.workspaceIds === undefined}
        or w.id = any(${sql.array([...(actor.workspaceIds ?? [])], "uuid")})
      )
    order by lower(w.name), w.slug
  `;
});

export const deleteWorkspace = Effect.fn("deleteWorkspace")(function* (
  actor: Actor,
  slug: string
) {
  const workspace = yield* requireWorkspace(actor, slug, "admin");

  yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* db`
        delete from api_tokens t
        where t.restricted and not exists (
          select 1 from api_token_workspaces a
          where a.token_id = t.id and a.workspace_id <> ${workspace.id}
        )
        and exists (
          select 1 from api_token_workspaces a
          where a.token_id = t.id and a.workspace_id = ${workspace.id}
        )
      `;
      yield* db`delete from workspaces where id = ${workspace.id}`;

      yield* Db.afterCommit(
        Effect.andThen(
          ObjectDeletions.wake,
          Effect.andThen(
            workspaceChanged(workspace.id),
            Realtime.closeWorkspace(workspace.id)
          )
        )
      );
    })
  );
});

const insertLabels = Effect.fn("insertLabels")(function* (workspaceId: string) {
  const db = yield* Db;

  yield* db`
    insert into labels ${sql(
      defaultLabels.map((label, position) => ({
        ...label,
        id: Bun.randomUUIDv7(),
        position,
        workspace_id: workspaceId,
      }))
    )}
  `;
});

const discardUnreferenced = Effect.fn("discardUnreferenced")(function* (
  prefix: string
) {
  const storage = yield* Storage;
  const db = yield* Db;
  const { objects } = yield* storage.list({ maxKeys: 1000, prefix });
  const keys = objects.map((object) => object.key);

  const referenced = yield* db<{ storageKey: string }>`
    select storage_key as "storageKey" from attachments
    where storage_key = any(${sql.array(keys, "text")})
  `;

  const kept = new Set(referenced.map((row) => row.storageKey));

  yield* ObjectDeletions.enqueue(keys.filter((key) => !kept.has(key)));
  yield* ObjectDeletions.wake;
});

const discardSeededUploads = Effect.fn("discardSeededUploads")(
  function* (workspaceId: string) {
    const db = yield* Db;

    yield* discardUnreferenced(`${workspaceId}/`);
    yield* db`delete from pending_prefixes where workspace_id = ${workspaceId}`;
  },
  Effect.catchCause((cause) =>
    Effect.logError("Discarding uploads failed", cause)
  )
);

export const createWorkspace = Effect.fn("createWorkspace")(function* (
  actor: Actor,
  { color = "indigo", demo = false, name, slug }: CreateWorkspace
) {
  if (actor.workspaceIds !== undefined) {
    return yield* forbidden(
      "A token restricted to workspaces cannot create workspaces"
    );
  }

  const id = Bun.randomUUIDv7();
  const pool = yield* Db;

  if (demo) {
    yield* pool`insert into pending_prefixes (workspace_id) values (${id})`;
  }

  yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      const inserted = yield* db<{ id: string }>`
        insert into workspaces (id, slug, name, color)
        values (${id}, ${slug}, ${name}, ${color})
        on conflict (slug) do nothing
        returning id
      `;

      if (inserted.length === 0) {
        return yield* slugTaken(slug);
      }

      yield* db`
        insert into workspace_members (workspace_id, user_id, role)
        values (${id}, ${actor.userId}, 'admin')
      `;
      yield* insertLabels(id);

      if (demo) {
        const key = yield* insertDemoProject(id, name);

        yield* addDemoData(actor, slug, key).pipe(Effect.orDie);
      }

      return id;
    })
  ).pipe(Effect.onError(() => (demo ? discardSeededUploads(id) : Effect.void)));

  if (demo) {
    yield* pool`delete from pending_prefixes where workspace_id = ${id}`;
  }

  return yield* requireWorkspace(actor, slug);
});

export const updateWorkspace = Effect.fn("updateWorkspace")(function* (
  actor: Actor,
  slug: string,
  changes: UpdateWorkspace
) {
  const workspace = yield* requireWorkspace(actor, slug, "admin");

  yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* db`
        update workspaces set
          name = coalesce(${changes.name ?? null}, name),
          slug = coalesce(${changes.slug ?? null}, slug),
          color = coalesce(${changes.color ?? null}, color),
          updated_at = now()
        where id = ${workspace.id}
      `;
      yield* Db.afterCommit(workspaceChanged(workspace.id));
    })
  ).pipe(onUniqueViolation(() => slugTaken(changes.slug ?? slug)));

  return yield* requireWorkspace(actor, changes.slug ?? slug);
});

export const replaceLogo = Effect.fn("replaceLogo")(function* (
  workspaceId: string,
  logoId: string | null
) {
  yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      const [row] = yield* db<{ id: string | null }>`
        select logo_attachment_id as id from workspaces
        where id = ${workspaceId}
        for update
      `;

      yield* db`
        update workspaces set logo_attachment_id = ${logoId}, updated_at = now()
        where id = ${workspaceId}
      `;

      const previous = row?.id ?? null;

      const removed =
        previous === null || previous === logoId
          ? []
          : yield* db<{ id: string }>`
              delete from attachments where id = ${previous}
              returning id
            `;

      yield* Db.afterCommit(
        Effect.andThen(
          removed.length === 0 ? Effect.void : ObjectDeletions.wake,
          workspaceChanged(workspaceId)
        )
      );
    })
  );
});

export const setLogo = Effect.fn("setLogo")(function* (
  actor: Actor,
  slug: string,
  request: HttpServerRequest.HttpServerRequest
) {
  const workspace = yield* requireWorkspace(actor, slug, "admin");

  const logo = yield* uploadAttachment(actor, { logoOf: slug }, request);

  yield* replaceLogo(workspace.id, logo.id);

  return yield* requireWorkspace(actor, slug);
});

export const removeLogo = Effect.fn("removeLogo")(function* (
  actor: Actor,
  slug: string
) {
  const workspace = yield* requireWorkspace(actor, slug, "admin");

  yield* replaceLogo(workspace.id, null);

  return yield* requireWorkspace(actor, slug);
});

export const WorkspacesHandlers: GroupLayer<"workspaces"> =
  HttpApiBuilder.group(FlintApi, "workspaces", (handlers) =>
    handlers
      .handle("list", () => withActor(listWorkspaces))
      .handle("create", ({ payload }) =>
        withActor((actor) => createWorkspace(actor, payload))
      )
      .handle("get", ({ params }) =>
        withActor((actor) => requireWorkspace(actor, params.slug))
      )
      .handle("update", ({ params, payload }) =>
        withActor((actor) => updateWorkspace(actor, params.slug, payload))
      )
      .handle("delete", ({ params }) =>
        withActor((actor) => deleteWorkspace(actor, params.slug))
      )
      .handleRaw("setLogo", ({ params, request }) =>
        withActor((actor) => setLogo(actor, params.slug, request))
      )
      .handle("removeLogo", ({ params }) =>
        withActor((actor) => removeLogo(actor, params.slug))
      )
  );

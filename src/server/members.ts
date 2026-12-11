import { Effect, Option, Schema } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import type { Actor } from "~/contract/auth";
import { BadGateway, conflict, NotFound, notFound } from "~/contract/errors";
import type { AddMember, Member, UpdateMember } from "~/contract/members";
import type { Role } from "~/contract/schemas";
import {
  isInstanceAdmin,
  requireRole,
  requireWorkspace,
} from "~/server/access";
import {
  closeMemberStreams,
  publishEvent,
  publishToUserEvent,
} from "~/server/bridge";
import { Config } from "~/server/config";
import { Db, jsonDates, sql } from "~/server/db/db";
import { withActor } from "~/server/http/actor";
import type { GroupLayer } from "~/server/http/actor";

const memberChanged = (workspaceId: string, username: string) =>
  publishEvent(workspaceId, {
    entity: "member",
    id: username,
    projectId: null,
  });

const GiteaUserSchema = Schema.Struct({
  id: Schema.Number,
  login: Schema.String,
});

const decodeGiteaUser = Schema.decodeUnknownOption(GiteaUserSchema);

const hiddenStatuses = new Set([401, 403, 404]);

const giteaDown = new BadGateway({
  code: "bad_gateway",
  message: "Gitea did not answer; try again later",
});

const findGiteaUser = Effect.fn("findGiteaUser")(function* (username: string) {
  const config = yield* Config;

  const response = yield* Effect.promise(
    async () =>
      await fetch(
        new URL(
          `/api/v1/users/${encodeURIComponent(username)}`,
          config.gitea.url
        ),
        { signal: AbortSignal.timeout(5000) }
      ).catch(() => null)
  );

  if (response !== null && hiddenStatuses.has(response.status)) {
    return null;
  }

  const user =
    response?.ok === true
      ? yield* Effect.promise(async () =>
          decodeGiteaUser(await response.json().catch(() => null))
        )
      : Option.none();

  if (user._tag === "None") {
    return yield* giteaDown;
  }

  return { giteaId: String(user.value.id), username: user.value.login };
});

const lockUsers = Effect.fn("lockUsers")(function* () {
  const db = yield* Db;

  yield* db`select pg_advisory_xact_lock(hashtext('flint_users'))`;
});

const rejectNameClash = Effect.fn("rejectNameClash")(function* (
  workspaceId: string,
  account: { giteaId: string; username: string }
) {
  const db = yield* Db;

  const [clash] = yield* db<{ pending: boolean }>`
    select false as pending
    from workspace_members m join users u on u.id = m.user_id
    where m.workspace_id = ${workspaceId} and u.gitea_id <> ${account.giteaId}
      and lower(u.username) = lower(${account.username})
    union all
    select true from invites
    where workspace_id = ${workspaceId} and gitea_id <> ${account.giteaId}
      and lower(gitea_username) = lower(${account.username})
    limit 1
  `;

  if (clash !== undefined) {
    yield* conflict(
      "conflict",
      clash.pending
        ? `A pending invite for another Gitea account is called @${account.username}; withdraw it first`
        : `Another member is called @${account.username} in Flint; whoever no longer uses that name in Gitea has to sign in to Flint again first`
    );
  }
});

const lastAdmin = () =>
  conflict("last_admin", "A workspace needs at least one admin");

export const listMembers = Effect.fn("listMembers")(function* (
  actor: Actor,
  slug: string
) {
  const workspace = yield* requireWorkspace(actor, slug);
  const db = yield* Db;

  const members = yield* db<Member>`
    select * from (
      select u.id as "userId", u.username, u.display_name as "displayName",
        u.avatar_url as "avatarUrl", m.role, false as pending,
        m.created_at as "joinedAt"
      from workspace_members m join users u on u.id = m.user_id
      where m.workspace_id = ${workspace.id}
      union all
      select null, i.gitea_username, i.gitea_username, '', i.role, true,
        i.created_at
      from invites i
      where i.workspace_id = ${workspace.id}
    ) members
    order by pending, lower(username)
  `;

  return members.map(jsonDates);
});

interface Target {
  inviteId: string | null;
  role: Role;
  userId: string | null;
}

const findTarget = Effect.fn("findTarget")(function* (
  workspaceId: string,
  username: string
) {
  const db = yield* Db;

  const rows = yield* db<Target>`
    select m.user_id as "userId", null::uuid as "inviteId", m.role
    from workspace_members m join users u on u.id = m.user_id
    where m.workspace_id = ${workspaceId}
      and lower(u.username) = lower(${username})
    union all
    select null, id, role from invites
    where workspace_id = ${workspaceId}
      and lower(gitea_username) = lower(${username})
    limit 2
  `;

  if (rows.length > 1) {
    return yield* conflict(
      "conflict",
      `${
        rows.some((row) => row.inviteId !== null)
          ? "A member and a pending invite are"
          : "Several members are"
      } called @${username} in Flint; whoever no longer uses that name in Gitea has to sign in to Flint again first`
    );
  }

  const [row] = rows;

  return row;
});

const lockAdmins = Effect.fn("lockAdmins")(function* (workspaceId: string) {
  const db = yield* Db;

  const admins = yield* db<{ user_id: string }>`
    select user_id from workspace_members
    where workspace_id = ${workspaceId} and role = 'admin'
    for update
  `;

  return admins.length;
});

type FoundUser = Omit<Member, "joinedAt" | "pending" | "role"> & {
  giteaId: string;
};

export const addMember = Effect.fn("addMember")(function* (
  actor: Actor,
  slug: string,
  { role = "member", username }: AddMember
) {
  const workspace = yield* requireWorkspace(actor, slug, "admin");
  const giteaUser = yield* findGiteaUser(username);

  return yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* lockUsers();

      const users = yield* db<FoundUser>`
        select id as "userId", gitea_id as "giteaId", username,
          display_name as "displayName", avatar_url as "avatarUrl"
        from users
        where ${
          giteaUser === null
            ? sql`lower(username) = lower(${username})`
            : sql`gitea_id = ${giteaUser.giteaId}`
        }
        limit 2
      `;

      if (users.length > 1) {
        return yield* conflict(
          "conflict",
          `Several Flint accounts are called @${username}; whoever no longer uses that name in Gitea has to sign in to Flint again first`
        );
      }

      const [found] = users;
      let member: Member;

      if (found === undefined) {
        if (giteaUser === null) {
          return yield* new NotFound({
            code: "not_found",
            message: `Flint cannot find @${username} in Gitea; ask them to sign in to Flint once, then add them`,
          });
        }

        yield* rejectNameClash(workspace.id, giteaUser);

        const [invited] = yield* db<{ joinedAt: Date }>`
          insert into invites (
            id, workspace_id, gitea_id, gitea_username, role, created_by
          )
          values (
            ${Bun.randomUUIDv7()}, ${workspace.id}, ${giteaUser.giteaId},
            ${giteaUser.username}, ${role}, ${actor.userId}
          )
          on conflict do nothing
          returning created_at as "joinedAt"
        `;

        if (invited === undefined) {
          return yield* conflict(
            "conflict",
            `@${giteaUser.username} is already invited`
          );
        }

        member = {
          avatarUrl: "",
          displayName: giteaUser.username,
          joinedAt: invited.joinedAt.toISOString(),
          pending: true,
          role,
          userId: null,
          username: giteaUser.username,
        };
      } else {
        const { giteaId, ...user } = found;

        yield* rejectNameClash(workspace.id, {
          giteaId,
          username: user.username,
        });

        const [added] = yield* db<{ joinedAt: Date }>`
          insert into workspace_members (workspace_id, user_id, role)
          values (${workspace.id}, ${user.userId}, ${role})
          on conflict do nothing
          returning created_at as "joinedAt"
        `;

        if (added === undefined) {
          return yield* conflict("conflict", `@${user.username} is a member`);
        }

        member = {
          ...user,
          joinedAt: added.joinedAt.toISOString(),
          pending: false,
          role,
        };
      }

      const { userId } = member;

      const event = {
        entity: "member",
        id: member.username,
        projectId: null,
      } as const;

      yield* Db.afterCommit(
        Effect.andThen(
          memberChanged(workspace.id, member.username),
          userId === null ? Effect.void : publishToUserEvent(userId, event)
        )
      );

      return member;
    })
  );
});

export const updateMember = Effect.fn("updateMember")(function* (
  actor: Actor,
  slug: string,
  username: string,
  { role }: UpdateMember
) {
  const workspace = yield* requireWorkspace(actor, slug, "admin");

  const target = yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* lockUsers();

      const admins = yield* lockAdmins(workspace.id);
      const found = yield* findTarget(workspace.id, username);

      if (found === undefined) {
        return yield* notFound("Member");
      }

      if (found.userId === null) {
        yield* db`update invites set role = ${role} where id = ${found.inviteId}`;
      } else {
        if (found.role === "admin" && role === "member" && admins === 1) {
          return yield* lastAdmin();
        }

        yield* db`
          update workspace_members set role = ${role}
          where workspace_id = ${workspace.id} and user_id = ${found.userId}
        `;
      }

      yield* Db.afterCommit(memberChanged(workspace.id, username));

      return found;
    })
  );

  const members = yield* listMembers(actor, slug);

  const updated = members.find((member) =>
    target.userId === null
      ? member.username.toLowerCase() === username.toLowerCase()
      : member.userId === target.userId
  );

  if (updated === undefined) {
    return yield* notFound("Member");
  }

  return updated;
});

const removeInvite = Effect.fn("removeInvite")(function* (
  workspaceId: string,
  username: string,
  inviteId: string | null
) {
  const db = yield* Db;

  yield* db`delete from invites where id = ${inviteId}`;
  yield* Db.afterCommit(memberChanged(workspaceId, username));
});

const removeUser = Effect.fn("removeUser")(function* (
  workspaceId: string,
  username: string,
  userId: string
) {
  const db = yield* Db;

  yield* db`
    delete from workspace_members
    where workspace_id = ${workspaceId} and user_id = ${userId}
  `;

  const admin = yield* isInstanceAdmin;

  const [stays] = yield* db<{ admin: boolean }>`
    select ${admin} as admin from users u where u.id = ${userId}
  `;

  yield* Db.afterCommit(
    Effect.andThen(
      memberChanged(workspaceId, username),
      stays?.admin === true
        ? Effect.void
        : closeMemberStreams(workspaceId, userId)
    )
  );
});

export const removeMember = Effect.fn("removeMember")(function* (
  actor: Actor,
  slug: string,
  username: string
) {
  const workspace = yield* requireWorkspace(actor, slug);

  yield* Db.transaction(
    Effect.gen(function* () {
      yield* lockUsers();

      const admins = yield* lockAdmins(workspace.id);
      const member = yield* findTarget(workspace.id, username);

      if (member?.userId !== actor.userId) {
        yield* requireRole(workspace.role, "admin");
      }

      if (member === undefined) {
        return yield* notFound("Member");
      }

      if (member.userId === null) {
        return yield* removeInvite(workspace.id, username, member.inviteId);
      }

      if (member.role === "admin" && admins === 1) {
        return yield* lastAdmin();
      }

      return yield* removeUser(workspace.id, username, member.userId);
    })
  );
});

export const MembersHandlers: GroupLayer<"members"> = HttpApiBuilder.group(
  FlintApi,
  "members",
  (handlers) =>
    handlers
      .handle("list", ({ params }) =>
        withActor((actor) => listMembers(actor, params.slug))
      )
      .handle("add", ({ params, payload }) =>
        withActor((actor) => addMember(actor, params.slug, payload))
      )
      .handle("update", ({ params, payload }) =>
        withActor((actor) =>
          updateMember(actor, params.slug, params.username, payload)
        )
      )
      .handle("remove", ({ params }) =>
        withActor((actor) => removeMember(actor, params.slug, params.username))
      )
);

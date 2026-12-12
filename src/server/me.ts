import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import type { Actor } from "~/contract/auth";
import type { Me } from "~/contract/me";
import { isInstanceAdmin } from "~/server/access";
import { Config } from "~/server/config";
import { Db } from "~/server/db/db";
import { withActor } from "~/server/http/actor";
import type { GroupLayer } from "~/server/http/actor";
import { Embeddings } from "~/server/integrations/openrouter";
import { jevEnabled } from "~/server/triage";
import { listWorkspaces } from "~/server/workspaces";

type Profile = Omit<
  Me,
  "giteaUrl" | "jev" | "semanticSearch" | "trashDays" | "workspaces"
>;

export const getMe = Effect.fn("getMe")(function* (actor: Actor) {
  const db = yield* Db;
  const config = yield* Config;
  const admin = yield* isInstanceAdmin;

  const [[user], workspaces] = yield* Effect.all(
    [
      db<Profile>`
        select u.id, u.username, u.display_name as "displayName", u.email,
          u.avatar_url as "avatarUrl", ${admin} as "isInstanceAdmin"
        from users u where u.id = ${actor.userId}
      `,
      listWorkspaces(actor),
    ],
    { concurrency: 2 }
  );

  if (user === undefined) {
    return yield* Effect.die(new Error(`User ${actor.userId} not found`));
  }

  return {
    ...user,
    giteaUrl: config.gitea.publicUrl,
    jev: yield* jevEnabled,
    semanticSearch: (yield* Embeddings).enabled(),
    trashDays: config.trashRetentionDays,
    workspaces,
  } satisfies Me;
});

export const MeHandlers: GroupLayer<"me"> = HttpApiBuilder.group(
  FlintApi,
  "me",
  (handlers) => handlers.handle("get", () => withActor(getMe))
);

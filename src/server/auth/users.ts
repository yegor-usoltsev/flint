import { Effect } from "effect";

import { Config } from "~/server/config";
import { Db } from "~/server/db/db";

export interface GiteaProfile {
  avatarUrl: string;
  email: string;
  giteaId: string;
  name: string;
  username: string;
}

export const signIn = Effect.fn("signIn")(function* (profile: GiteaProfile) {
  const config = yield* Config;

  return yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* db`select pg_advisory_xact_lock(hashtext('flint_users'))`;

      const [user] = yield* db<{ id: string }>`
        insert into users (
          id, gitea_id, username, name, email, avatar_url, is_instance_admin
        )
        values (
          ${Bun.randomUUIDv7()},
          ${profile.giteaId},
          ${profile.username},
          ${profile.name},
          ${profile.email},
          ${profile.avatarUrl},
          ${config.instanceAdmins.length === 0}
            and not exists (select 1 from users)
        )
        on conflict (gitea_id) do update set
          username = excluded.username,
          name = excluded.name,
          email = excluded.email,
          avatar_url = excluded.avatar_url,
          updated_at = now()
        returning id
      `;

      if (user === undefined) {
        return yield* Effect.die(new Error("User upsert returned no row"));
      }

      yield* db`
        insert into workspace_members (workspace_id, user_id, role)
        select workspace_id, ${user.id}, role from invites
        where gitea_id = ${profile.giteaId}
        on conflict do nothing
      `;
      yield* db`delete from invites where gitea_id = ${profile.giteaId}`;

      return user.id;
    })
  );
});

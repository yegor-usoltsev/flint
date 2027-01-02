import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import type { Actor } from "~/contract/auth";
import { forbidden, notFound } from "~/contract/errors";
import type { ApiToken, CreatedApiToken, CreateToken } from "~/contract/tokens";
import { isUuid, requireWorkspace } from "~/server/access";
import { Db, jsonDates, sql } from "~/server/db/db";
import { withActor } from "~/server/http/actor";
import type { GroupLayer } from "~/server/http/actor";
import { Realtime } from "~/server/realtime/hub";
import { hashToken, newSecret } from "~/server/secrets";

const tokenColumns = sql`
  t.id, t.name, t.prefix, t.read_only as "readOnly",
  t.created_at as "createdAt",
  t.last_used_at as "lastUsedAt",
  case when t.restricted then coalesce((
    select json_agg(
      json_build_object('id', w.id, 'slug', w.slug, 'name', w.name)
      order by lower(w.name), w.slug
    )
    from api_token_workspaces a join workspaces w on w.id = a.workspace_id
    where a.token_id = t.id
  ), '[]') end as workspaces
`;

// oxlint-disable-next-line typescript/promise-function-async -- Returns an unexecuted Bun SQL fragment, which is thenable.
const withinActor = (actor: Actor) => sql`
  (
    ${actor.workspaceIds === undefined}
    or (
      t.restricted and not exists (
        select 1 from api_token_workspaces a
        where a.token_id = t.id
          and a.workspace_id <> all(${sql.array([...(actor.workspaceIds ?? [])], "uuid")})
      )
    )
  )
`;

const selectToken = Effect.fn("selectToken")(function* (id: string) {
  const db = yield* Db;

  const [token] = yield* db<ApiToken>`
    select ${tokenColumns} from api_tokens t where t.id = ${id}
  `;

  if (token === undefined) {
    return yield* notFound("Token");
  }

  return jsonDates(token);
});

export const createToken = Effect.fn("createToken")(function* (
  actor: Actor,
  { name, readOnly = false, workspace, workspaces }: CreateToken
) {
  const slugs = workspaces ?? (workspace === undefined ? null : [workspace]);

  if (actor.workspaceIds !== undefined && slugs === null) {
    return yield* forbidden(
      "A token restricted to workspaces can only create tokens within them"
    );
  }

  const scope =
    slugs === null
      ? null
      : yield* Effect.forEach(
          [...new Set(slugs)],
          (slug) => requireWorkspace(actor, slug),
          { concurrency: "unbounded" }
        );

  const token = `flint_${newSecret()}`;
  const id = Bun.randomUUIDv7();

  return yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* db`
        insert into api_tokens (
          id, user_id, restricted, read_only, name, token_hash, prefix
        )
        values (
          ${id}, ${actor.userId}, ${scope !== null}, ${readOnly}, ${name},
          ${hashToken(token)}, ${token.slice(0, 14)}
        )
      `;

      if (scope !== null) {
        yield* db`
          insert into api_token_workspaces ${sql(
            scope.map((item) => ({ token_id: id, workspace_id: item.id }))
          )}
        `;
      }

      return { ...(yield* selectToken(id)), token } satisfies CreatedApiToken;
    })
  );
});

export const listTokens = Effect.fn("listTokens")(function* (actor: Actor) {
  const db = yield* Db;

  const tokens = yield* db<ApiToken>`
    select ${tokenColumns}
    from api_tokens t
    where t.user_id = ${actor.userId} and t.revoked_at is null
      and ${withinActor(actor)}
    order by t.created_at desc
  `;

  return tokens.map(jsonDates);
});

export const revokeToken = Effect.fn("revokeToken")(function* (
  actor: Actor,
  id: string
) {
  yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      const rows = isUuid(id)
        ? yield* db<{ id: string }>`
            update api_tokens t set revoked_at = now()
            where t.id = ${id} and t.user_id = ${actor.userId}
              and t.revoked_at is null and ${withinActor(actor)}
            returning t.id
          `
        : [];

      const [revoked] = rows;

      yield* revoked === undefined
        ? notFound("Token")
        : Db.afterCommit(Realtime.closeToken(revoked.id));
    })
  );
});

export const TokensHandlers: GroupLayer<"tokens"> = HttpApiBuilder.group(
  FlintApi,
  "tokens",
  (handlers) =>
    handlers
      .handle("list", () => withActor(listTokens))
      .handle("create", ({ payload }) =>
        withActor((actor) => createToken(actor, payload))
      )
      .handle("revoke", ({ params }) =>
        withActor((actor) => revokeToken(actor, params.tokenId))
      )
);

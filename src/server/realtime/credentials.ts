import { Effect } from "effect";

import { isInstanceAdmin } from "~/server/access";
import { Db } from "~/server/db/db";

export interface Subscriber {
  readonly id: number;
  readonly sessionId: string | null;
  readonly tokenId: string | null;
  readonly userId: string;
  readonly workspaceId: string;
}

export const validSubscribers = Effect.fn("validSubscribers")(function* (
  subscribers: readonly Subscriber[]
) {
  if (subscribers.length === 0) {
    return new Set<number>();
  }

  const db = yield* Db;
  const admin = yield* isInstanceAdmin;

  const rows = yield* db<{ id: number }>`
    select s.id
    from jsonb_to_recordset(${subscribers.map(
      ({ id, sessionId, tokenId, userId, workspaceId }) => ({
        id,
        sessionId,
        tokenId,
        userId,
        workspaceId,
      })
    )}::jsonb) as s(
      id int, "userId" uuid, "workspaceId" uuid, "sessionId" text, "tokenId" uuid
    )
    join users u on u.id = s."userId"
    join workspaces w on w.id = s."workspaceId"
    where (
      exists (
        select 1 from sessions x
        where x.token_hash = s."sessionId" and x.user_id = s."userId"
          and x.expires_at > now()
      )
      or exists (
        select 1 from api_tokens t
        where t.id = s."tokenId" and t.user_id = s."userId"
          and t.revoked_at is null
          and (not t.restricted or exists (
            select 1 from api_token_workspaces a
            where a.token_id = t.id and a.workspace_id = s."workspaceId"
          ))
      )
    )
    and (${admin} or exists (
      select 1 from workspace_members m
      where m.workspace_id = s."workspaceId" and m.user_id = s."userId"
    ))
  `;

  return new Set(rows.map((row) => row.id));
});

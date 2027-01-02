import { Effect } from "effect";

import type { Actor } from "~/contract/auth";
import type { IssueEventKind } from "~/contract/issues";
import { Db } from "~/server/db/db";
import { queueDeliveries } from "~/server/webhooks/queue";

export interface EventInput {
  from?: unknown;
  kind: IssueEventKind;
  to?: unknown;
}

export const recordEvents = Effect.fnUntraced(function* (
  actor: Actor,
  issueId: string,
  events: readonly EventInput[]
) {
  if (events.length === 0) {
    return;
  }

  const db = yield* Db;

  const rows = events.map(({ from, kind, to }) => ({
    kind,
    from_value: from,
    id: Bun.randomUUIDv7(),
    to_value: to,
  }));

  yield* db`
    insert into issue_events (
      id, issue_id, actor_id, via_token_id, via_jev, kind, from_value, to_value
    )
    select e.id, ${issueId}, ${actor.userId}, ${actor.tokenId ?? null},
      ${actor.viaJev === true}, e.kind, e.from_value, e.to_value
    from jsonb_to_recordset(${rows}::jsonb)
      as e(id uuid, kind text, from_value jsonb, to_value jsonb)
  `;

  yield* queueDeliveries(actor, issueId, events);
});

export const touchDescriptionEvent = Effect.fnUntraced(function* (
  actor: Actor,
  issueId: string
) {
  const db = yield* Db;

  const touched = yield* db<{ id: string }>`
    update issue_events set created_at = now()
    where id = (
      select id from issue_events where issue_id = ${issueId}
      order by created_at desc, id desc limit 1
    )
      and kind = 'description'
      and actor_id = ${actor.userId}
      and via_token_id is not distinct from ${actor.tokenId ?? null}::uuid
      and created_at > now() - interval '10 minutes'
    returning id
  `;

  return touched.length > 0;
});

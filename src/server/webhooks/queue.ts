import { Effect } from "effect";

import type { Actor } from "~/contract/auth";
import type { IssueEventKind } from "~/contract/issues";
import type { WebhookEvent } from "~/contract/webhooks";
import { userRef } from "~/server/access";
import { Config } from "~/server/config";
import { Db, sql } from "~/server/db/db";

const webhookEvents: Partial<Record<IssueEventKind, WebhookEvent>> = {
  comment_created: "comment.created",
  created: "issue.created",
  label_added: "issue.label_added",
  label_removed: "issue.label_removed",
  status: "issue.status_changed",
};

const statusRef = sql`
  json_build_object('id', s.id, 'name', s.name, 'category', s.category)
`;

const labelRef = sql`json_build_object('id', l.id, 'name', l.name)`;

export const queueDeliveries = Effect.fnUntraced(function* (
  actor: Actor,
  issueId: string,
  changes: readonly {
    readonly from?: unknown;
    readonly kind: IssueEventKind;
    readonly to?: unknown;
  }[]
) {
  const events = changes.flatMap(({ from, kind, to }, position) => {
    const event = webhookEvents[kind];

    return event === undefined
      ? []
      : [{ event, position, subject: from ?? to }];
  });

  if (events.length === 0) {
    return;
  }

  const { appUrl } = yield* Config;
  const db = yield* Db;

  yield* db`
    with deliveries as materialized (
      select uuidv7() as id, h.id as webhook_id, e.event, e.subject
      from issues i
      join project_webhooks h on h.project_id = i.project_id
      cross join jsonb_to_recordset(${events}::jsonb)
        as e(event text, position int, subject uuid)
      where i.id = ${issueId}
      order by e.position
    )
    insert into project_webhook_deliveries (
      id, webhook_id, issue_id, event, body
    )
    select d.id, d.webhook_id, i.id, d.event, json_build_object(
      'id', d.id,
      'event', d.event,
      'createdAt', ${new Date().toISOString()}::text,
      'actor', (select ${userRef} from users u where u.id = ${actor.userId}),
      'viaApi', ${actor.tokenId !== undefined}::boolean,
      'viaJev', ${actor.viaJev === true}::boolean,
      'project', json_build_object('id', p.id, 'key', p.key, 'name', p.name),
      'issue', json_build_object(
        'id', i.id, 'key', p.key || '-' || i.number, 'title', i.title,
        'url', ${new URL("/issue/", appUrl).href}::text
          || p.key || '-' || i.number,
        'priority', i.priority,
        'status', (
          select ${statusRef} from statuses s where s.id = i.status_id
        ),
        'assignee', (
          select ${userRef} from users u where u.id = i.assignee_id
        ),
        'labels', (
          select coalesce(json_agg(${labelRef} order by lower(l.name)), '[]')
          from issue_labels x join labels l on l.id = x.label_id
          where x.issue_id = i.id
        )
      ),
      'previousStatus', (
        select ${statusRef} from statuses s where s.id = d.subject
      ),
      'label', (select ${labelRef} from labels l where l.id = d.subject),
      'comment', (
        select json_build_object('id', c.id, 'body', c.body_md)
        from comments c where c.id = d.subject
      )
    )::text
    from deliveries d
    join issues i on i.id = ${issueId}
    join projects p on p.id = i.project_id
  `;
});

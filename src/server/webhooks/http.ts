import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import type { Actor } from "~/contract/auth";
import { conflict, invalid, notFound } from "~/contract/errors";
import type {
  CreatedWebhook,
  CreateWebhook,
  Webhook,
  WebhookDelivery,
} from "~/contract/webhooks";
import {
  findProject,
  isUuid,
  requireRole,
  userRef,
  workspaceRole,
} from "~/server/access";
import { Db, jsonDates, sql } from "~/server/db/db";
import { withActor } from "~/server/http/actor";
import type { GroupLayer } from "~/server/http/actor";
import { newSecret } from "~/server/secrets";
import { resolveTarget } from "~/server/webhooks/target";

const maxWebhooks = 10;
const logLength = 50;

const webhookColumns = sql`
  h.id, h.url, h.created_at as "createdAt",
  h.via_token_id is not null as "viaApi",
  (select ${userRef} from users u where u.id = h.created_by) as "createdBy"
`;

const findOwnProject = Effect.fnUntraced(function* (actor: Actor, key: string) {
  const { project, role } = yield* findProject(actor, key);

  yield* requireRole(role, "admin");

  return project;
});

export const listWebhooks = Effect.fn("listWebhooks")(function* (
  actor: Actor,
  key: string
) {
  const project = yield* findOwnProject(actor, key);
  const db = yield* Db;

  const webhooks = yield* db<Webhook>`
    select ${webhookColumns} from project_webhooks h
    where h.project_id = ${project.id}
    order by h.id
  `;

  return webhooks.map(jsonDates);
});

export const createWebhook = Effect.fn("createWebhook")(function* (
  actor: Actor,
  key: string,
  { url }: CreateWebhook
) {
  const project = yield* findOwnProject(actor, key);

  yield* resolveTarget(url).pipe(
    Effect.catchTag("Undeliverable", ({ message }) => invalid(message))
  );

  const db = yield* Db;

  const [webhook] = yield* db<CreatedWebhook>`
    insert into project_webhooks as h (
      id, project_id, url, secret, created_by, via_token_id
    )
    select ${Bun.randomUUIDv7()}, ${project.id}, ${url}, ${newSecret()},
      ${actor.userId}, ${actor.tokenId ?? null}
    where (
      select count(*) from project_webhooks where project_id = ${project.id}
    ) < ${maxWebhooks}
    returning ${webhookColumns}, h.secret
  `;

  if (webhook === undefined) {
    return yield* conflict(
      "conflict",
      `A project can have at most ${maxWebhooks} webhooks`
    );
  }

  return jsonDates(webhook);
});

const checkWebhook = Effect.fnUntraced(function* (actor: Actor, id: string) {
  const db = yield* Db;

  const [webhook] = isUuid(id)
    ? yield* db<{ workspaceId: string }>`
        select p.workspace_id as "workspaceId"
        from project_webhooks h join projects p on p.id = h.project_id
        where h.id = ${id}
      `
    : [];

  const role =
    webhook === undefined
      ? null
      : yield* workspaceRole(actor, webhook.workspaceId);

  return yield* role === null
    ? notFound("Webhook")
    : requireRole(role, "admin");
});

export const deleteWebhook = Effect.fn("deleteWebhook")(function* (
  actor: Actor,
  id: string
) {
  yield* checkWebhook(actor, id);

  const db = yield* Db;

  yield* db`delete from project_webhooks where id = ${id}`;
});

export const listDeliveries = Effect.fn("listDeliveries")(function* (
  actor: Actor,
  id: string
) {
  yield* checkWebhook(actor, id);

  const db = yield* Db;

  const deliveries = yield* db<WebhookDelivery>`
    select d.id, d.event, p.key || '-' || i.number as "issueKey", d.attempts,
      d.result, d.created_at as "createdAt", d.delivered_at as "deliveredAt",
      d.next_attempt_at as "nextAttemptAt"
    from project_webhook_deliveries d
    join issues i on i.id = d.issue_id
    join projects p on p.id = i.project_id
    where d.webhook_id = ${id}
    order by d.id desc
    limit ${logLength}
  `;

  return deliveries.map(jsonDates);
});

export const WebhooksHandlers: GroupLayer<"webhooks"> = HttpApiBuilder.group(
  FlintApi,
  "webhooks",
  (handlers) =>
    handlers
      .handle("list", ({ params }) =>
        withActor((actor) => listWebhooks(actor, params.key))
      )
      .handle("create", ({ params, payload }) =>
        withActor((actor) => createWebhook(actor, params.key, payload))
      )
      .handle("delete", ({ params }) =>
        withActor((actor) => deleteWebhook(actor, params.webhookId))
      )
      .handle("deliveries", ({ params }) =>
        withActor((actor) => listDeliveries(actor, params.webhookId))
      )
);

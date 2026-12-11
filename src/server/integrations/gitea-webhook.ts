import { createHmac, timingSafeEqual } from "node:crypto";

import { Effect } from "effect";

import { Config } from "~/server/config";
import { Db } from "~/server/db/db";
import { errorResponse, readLimited } from "~/server/http/plain";
import { processEvent } from "~/server/integrations/gitea-webhook-events";
import type { Outcome } from "~/server/integrations/gitea-webhook-links";
import { InvalidPayload } from "~/server/integrations/gitea-webhook-payloads";
import { Realtime } from "~/server/realtime/hub";
import { startServerRuntime } from "~/server/server-runtime";

const maxPayloadBytes = 5 * 1024 * 1024;

const isSigned = (
  secret: string,
  body: Uint8Array,
  signature: string | null
) => {
  const expected = createHmac("sha256", secret).update(body).digest();
  const given = Buffer.from(signature ?? "", "hex");

  return given.length === expected.length && timingSafeEqual(given, expected);
};

const deliver = Effect.fn("deliver")(function* (
  deliveryId: string,
  event: string,
  payload: string
) {
  const outcome = yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      const fresh = yield* db<{ delivery_id: string }>`
        insert into webhook_deliveries (delivery_id, event, status)
        values (${deliveryId}, ${event}, 'processing')
        on conflict (delivery_id) do update set status = 'processing', error = null
        where webhook_deliveries.status = 'failed'
        returning delivery_id
      `;

      if (fresh.length === 0) {
        return null;
      }

      const result: Outcome = yield* processEvent(event, payload);

      yield* db`
        update webhook_deliveries set status = ${result.status}, error = ${result.note}
        where delivery_id = ${deliveryId}
      `;

      yield* Db.afterCommit(
        Effect.forEach(
          new Map(result.issues.map((issue) => [issue.id, issue])).values(),
          (issue) =>
            Realtime.publish(issue.workspaceId, {
              entity: "issue",
              id: issue.id,
              projectId: issue.projectId,
            }),
          { discard: true }
        )
      );

      return result;
    })
  );

  return outcome === null
    ? Response.json({ status: "duplicate" })
    : Response.json({ status: outcome.status });
});

const recordFailure = Effect.fn("recordFailure")(function* (
  deliveryId: string,
  event: string,
  message: string
) {
  const db = yield* Db;

  yield* db`
    insert into webhook_deliveries (delivery_id, event, status, error)
    values (${deliveryId}, ${event}, 'failed', ${message})
    on conflict (delivery_id) do update set status = 'failed', error = excluded.error
    where webhook_deliveries.status = 'failed'
  `;
});

export const receiveGiteaWebhook = async ({
  request,
}: {
  request: Request;
}) => {
  const [runtime, body] = await Promise.all([
    startServerRuntime(),
    readLimited(request, maxPayloadBytes),
  ]);

  const { gitea } = await runtime.runPromise(Config);

  if (body === null) {
    return errorResponse(413, "too_large", "Payload too large");
  }

  if (
    !isSigned(
      gitea.webhookSecret,
      body,
      request.headers.get("x-gitea-signature")
    )
  ) {
    return errorResponse(401, "unauthorized", "Invalid signature");
  }

  const deliveryId = request.headers.get("x-gitea-delivery") ?? "";
  const event = request.headers.get("x-gitea-event") ?? "";
  const payload = new TextDecoder().decode(body);

  if (deliveryId === "") {
    return errorResponse(400, "invalid_request", "Missing X-Gitea-Delivery");
  }

  return await runtime.runPromise(
    deliver(deliveryId, event, payload).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          const [failure] = cause.reasons.flatMap((reason) =>
            reason._tag === "Fail" ? [reason.error] : []
          );

          const message =
            failure instanceof Error
              ? failure.message
              : "Webhook processing failed";

          yield* Effect.logError("Gitea webhook failed", {
            cause,
            deliveryId,
            event,
          });
          yield* recordFailure(deliveryId, event, message).pipe(
            Effect.catchCause((recordCause) =>
              Effect.logError("Recording a failed webhook failed", recordCause)
            )
          );

          return failure instanceof InvalidPayload
            ? errorResponse(400, "invalid_request", failure.message)
            : errorResponse(500, "internal", "Webhook processing failed");
        })
      )
    )
  );
};

import { createHmac } from "node:crypto";
import http from "node:http";
import https from "node:https";

import { Effect, FiberMap, Layer, Schedule, Semaphore } from "effect";

import { Db, sql } from "~/server/db/db";
import { resolveTarget, Undeliverable } from "~/server/webhooks/target";

const retentionDays = 7;
const concurrentRequests = 20;

const retryDelays = [
  "30 seconds",
  "5 minutes",
  "30 minutes",
  "2 hours",
  "8 hours",
];

interface Claimed {
  body: string;
  event: string;
  id: string;
  secret: string;
  url: string;
}

const claim = Effect.fnUntraced(function* (webhookId: string) {
  const db = yield* Db;

  const [delivery] = yield* db<Claimed>`
    update project_webhook_deliveries d set
      attempts = d.attempts + 1,
      next_attempt_at = now()
        + (${sql.array(retryDelays, "text")})[d.attempts + 1]::interval
    from project_webhooks h
    where h.id = d.webhook_id and d.id = (
      select id from project_webhook_deliveries
      where webhook_id = ${webhookId} and next_attempt_at <= now()
      order by next_attempt_at, id
      limit 1
      for update skip locked
    )
    returning d.id, d.event, d.body, h.url, h.secret
  `;

  return delivery;
});

export const post = (
  { addresses, url }: Effect.Success<ReturnType<typeof resolveTarget>>,
  headers: Record<string, string>,
  body: string
) =>
  Effect.callback<number, Undeliverable>((resume) => {
    const request = (url.protocol === "https:" ? https : http).request(
      url,
      {
        headers,
        lookup: (_hostname, _options, answer) => {
          answer(null, addresses);
        },
        method: "POST",
      },
      (response) => {
        response.destroy();
        resume(Effect.succeed(response.statusCode ?? 0));
      }
    );

    request.on("error", (error) => {
      const code = "code" in error ? ` (${String(error.code)})` : "";

      resume(
        Effect.fail(new Undeliverable({ message: `Connection failed${code}` }))
      );
    });
    request.end(body);

    return Effect.sync(() => {
      request.destroy();
    });
  });

const send = ({ body, event, id, secret, url }: Claimed) =>
  Effect.gen(function* () {
    const target = yield* resolveTarget(url);
    const signature = createHmac("sha256", secret).update(body).digest("hex");

    return yield* post(
      target,
      {
        "Content-Length": String(Buffer.byteLength(body)),
        "Content-Type": "application/json",
        "User-Agent": "Flint-Webhook",
        "X-Flint-Delivery": id,
        "X-Flint-Event": event,
        "X-Flint-Signature-256": `sha256=${signature}`,
      },
      body
    );
  }).pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () =>
        Effect.fail(
          new Undeliverable({ message: "No answer within 10 seconds" })
        ),
    }),
    Effect.match({
      onFailure: ({ message }) => ({ delivered: false, result: message }),
      onSuccess: (status) => ({
        delivered: status >= 200 && status < 300,
        result: `HTTP ${status}`,
      }),
    })
  );

const deliverNext = Effect.fnUntraced(function* (webhookId: string) {
  const db = yield* Db;
  const delivery = yield* claim(webhookId);

  if (delivery === undefined) {
    return false;
  }

  const { delivered, result } = yield* send(delivery);

  yield* db`
    update project_webhook_deliveries set
      result = ${result},
      delivered_at = case when ${delivered} then now() end,
      next_attempt_at = case when ${delivered} then null else next_attempt_at end
    where id = ${delivery.id}
  `;

  return true;
});

const requestSlots = Semaphore.makeUnsafe(concurrentRequests);

// Wait for the slot before the claim: a claimed delivery is due again after the first retry delay, so another container would send it too.
export const deliverDue = Effect.fn("deliverDue")((webhookId: string) =>
  Semaphore.withPermit(requestSlots, deliverNext(webhookId)).pipe(
    Effect.repeat({ while: (found) => found }),
    Effect.asVoid
  )
);

export const purgeDeliveries = Effect.fn("purgeDeliveries")(function* () {
  const db = yield* Db;

  yield* db`
    delete from project_webhook_deliveries
    where created_at < now() - make_interval(days => ${retentionDays})
  `;
});

export const WebhookDeliveriesLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const db = yield* Db;
    const running = yield* FiberMap.make<string>();

    const logFailure = Effect.catchCause((cause) =>
      Effect.logError("Delivering webhooks failed", cause)
    );

    const startDue = Effect.gen(function* () {
      const due = yield* db<{ id: string }>`
        select distinct webhook_id as id from project_webhook_deliveries
        where next_attempt_at <= now()
      `;

      for (const { id } of due) {
        yield* FiberMap.run(running, id, logFailure(deliverDue(id)), {
          onlyIfMissing: true,
        });
      }
    });

    yield* logFailure(startDue).pipe(
      Effect.repeat(Schedule.spaced("2 seconds")),
      Effect.forkScoped
    );
  })
);

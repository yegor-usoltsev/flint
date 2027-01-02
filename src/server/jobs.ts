import { Clock, Effect, Layer } from "effect";

import { Config } from "~/server/config";
import { Embeddings } from "~/server/integrations/openrouter";
import { sweepStorage } from "~/server/storage/sweep";
import { purgeTrash } from "~/server/trash";
import {
  purgeDeliveries,
  WebhookDeliveriesLayer,
} from "~/server/webhooks/deliver";

const nextRun = (expression: string, from: number) => {
  try {
    return Bun.cron.parse(expression, new Date(from));
  } catch {
    return null;
  }
};

export const cronJob = <R>(
  name: string,
  variable: string,
  expression: string,
  job: Effect.Effect<unknown, unknown, R>
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      if (nextRun(expression, yield* Clock.currentTimeMillis) === null) {
        yield* Effect.die(
          new Error(
            `${variable} is "${expression}", which is not a cron schedule that ever runs: use five fields (minute hour day-of-month month day-of-week) or a nickname such as @daily, @weekly or @hourly`
          )
        );
      }

      const runOnce = job.pipe(
        Effect.catchCause((cause) => Effect.logError(`${name} failed`, cause)),
        Effect.uninterruptible
      );

      const waitForNext = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const next = nextRun(expression, now);

        return yield* next === null
          ? Effect.never
          : Effect.sleep(Math.max(0, next.getTime() - now));
      });

      yield* Effect.andThen(waitForNext, runOnce).pipe(
        Effect.forever,
        Effect.forkScoped
      );
    })
  );

export const withCatchUp = <A, E, R, R2>(
  job: Effect.Effect<A, E, R>,
  catchUp: Effect.Effect<unknown, unknown, R2>
) =>
  job.pipe(
    Effect.ensuring(
      catchUp.pipe(
        Effect.catchCause((cause) =>
          Effect.logError("Embedding catch-up failed", cause)
        )
      )
    )
  );

export const JobsLayer = Layer.unwrap(
  Effect.map(Config, (config) =>
    Layer.mergeAll(
      cronJob(
        "Storage sweep",
        "FLINT_STORAGE_SWEEP_CRON",
        config.storageSweepCron,
        withCatchUp(
          sweepStorage(),
          Effect.flatMap(Embeddings, (embeddings) => embeddings.backfill)
        )
      ),
      cronJob(
        "Trash purge",
        "FLINT_TRASH_PURGE_CRON",
        config.trashPurgeCron,
        purgeTrash()
      ),
      cronJob(
        "Webhook log purge",
        "FLINT_TRASH_PURGE_CRON",
        config.trashPurgeCron,
        purgeDeliveries()
      ),
      WebhookDeliveriesLayer
    )
  )
);

import { Cron, Effect, Layer, Result } from "effect";

import { Config } from "~/server/config";
import { Embeddings } from "~/server/integrations/openrouter";
import { sweepStorage } from "~/server/storage/sweep";
import { purgeTrash } from "~/server/trash";

export const cronJob = <R>(
  name: string,
  expression: string,
  job: Effect.Effect<unknown, unknown, R>
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const parsed = Cron.parse(expression);

      const cron = yield* Result.isFailure(parsed)
        ? Effect.die(
            new Error(
              `The ${name} schedule "${expression}" is not a cron expression`
            )
          )
        : Effect.succeed(parsed.success);

      const runOnce = job.pipe(
        Effect.catchCause((cause) => Effect.logError(`${name} failed`, cause)),
        Effect.uninterruptible
      );

      const waitForNext = Effect.suspend(() =>
        Effect.sleep(Math.max(0, Cron.next(cron).getTime() - Date.now()))
      );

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
        config.storageSweepCron,
        withCatchUp(
          sweepStorage(),
          Effect.flatMap(Embeddings, (embeddings) => embeddings.backfill)
        )
      ),
      cronJob("Trash purge", config.trashPurgeCron, purgeTrash())
    )
  )
);

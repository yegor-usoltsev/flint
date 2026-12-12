import { Deferred, Effect, Fiber, Schedule } from "effect";

import { Db, sql } from "~/server/db/db";
import { Realtime } from "~/server/realtime/hub";
import type { ServerServices } from "~/server/runtime";
import { startServerRuntime } from "~/server/server-runtime";

export const testRuntime = await startServerRuntime();

export const runTest = async <A, E>(
  effect: Effect.Effect<A, E, ServerServices>
) => await testRuntime.runPromise(effect);

export const hub = await runTest(Realtime);

export const outcome = async (pending: PromiseLike<unknown>) => {
  try {
    await pending;

    return "ran";
  } catch {
    return "rejected";
  }
};

const blockedQueries = Effect.flatMap(Db, (db) =>
  db<{ count: number }>`
    select count(*)::int as count from pg_stat_activity
    where datname = current_database() and wait_event_type = 'Lock'
  `.pipe(Effect.map(([row]) => row?.count ?? 0))
);

export const lockTable = async (
  table: "attachments" | "issues" | "projects"
) => {
  const locked = Deferred.makeUnsafe<true>();
  const release = Deferred.makeUnsafe<true>();

  const holder = testRuntime.runFork(
    Db.transaction(
      Effect.flatMap(
        Db,
        (db) => db`lock table ${sql(table)} in access exclusive mode`
      ).pipe(
        Effect.andThen(Deferred.succeed(locked, true)),
        Effect.andThen(Deferred.await(release))
      )
    )
  );

  await testRuntime.runPromise(Deferred.await(locked));

  return {
    blocked: async () => {
      await testRuntime.runPromise(
        blockedQueries.pipe(
          Effect.repeat({
            schedule: Schedule.spaced("10 millis"),
            until: (count) => count > 0,
          }),
          Effect.timeout("3 seconds")
        )
      );
    },
    cleared: async () => {
      await testRuntime.runPromise(
        blockedQueries.pipe(
          Effect.repeat({
            schedule: Schedule.spaced("10 millis"),
            until: (count) => count === 0,
          }),
          Effect.timeout("3 seconds")
        )
      );
    },
    release: async () => {
      await testRuntime.runPromise(
        Effect.andThen(Deferred.succeed(release, true), Fiber.join(holder))
      );
    },
  };
};

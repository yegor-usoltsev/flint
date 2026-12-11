import { Context, Effect, Layer, Queue, Semaphore } from "effect";

import { Db, sql } from "~/server/db/db";
import type { SqlError } from "~/server/db/db";
import { Storage } from "~/server/storage/storage";

const batchSize = 100;

export interface DrainResult {
  readonly deleted: number;
  readonly failed: number;
  readonly kept: number;
}

interface Claimed {
  readonly createdAt: Date;
  readonly key: string;
  readonly referenced: boolean;
}

interface Cursor {
  readonly createdAt: Date;
  readonly key: string;
}

export interface Deletions {
  readonly drain: (options?: {
    readonly retry?: boolean;
  }) => Effect.Effect<DrainResult, SqlError>;
  readonly enqueue: (keys: readonly string[]) => Effect.Effect<void, SqlError>;
  readonly wake: Effect.Effect<void>;
}

export class ObjectDeletions extends Context.Service<
  ObjectDeletions,
  Deletions
>()("flint/ObjectDeletions") {
  static readonly enqueue = (keys: readonly string[]) =>
    Effect.flatMap(ObjectDeletions, (deletions) => deletions.enqueue(keys));

  static readonly wake = Effect.flatMap(
    ObjectDeletions,
    (deletions) => deletions.wake
  );
}

export const ObjectDeletionsLayer = Layer.effect(
  ObjectDeletions,
  Effect.gen(function* () {
    const db = yield* Db;
    const storage = yield* Storage;
    const draining = yield* Semaphore.make(1);

    const signal = yield* Queue.make<true>({
      capacity: 1,
      strategy: "dropping",
    });

    const claim = (retry: boolean, after: Cursor | null) =>
      db<Claimed>`
        with batch as (
          select o.storage_key, o.created_at from object_deletions o
          where (${retry} or o.attempts = 0)
            and (${after === null}
              or (o.created_at, o.storage_key)
                > (${after?.createdAt ?? null}::timestamptz, ${after?.key ?? null}::text))
          order by o.created_at, o.storage_key
          limit ${batchSize}
        ),
        kept as (
          delete from object_deletions o
          using batch b
          where o.storage_key = b.storage_key
            and exists (
              select 1 from attachments a where a.storage_key = o.storage_key
            )
          returning o.storage_key
        )
        select b.storage_key as key, b.created_at as "createdAt",
          b.storage_key in (select storage_key from kept) as referenced
        from batch b
        order by b.created_at, b.storage_key
      `;

    const settle = (deleted: readonly string[], failed: readonly string[][]) =>
      Effect.andThen(
        deleted.length === 0
          ? Effect.void
          : db`
              delete from object_deletions
              where storage_key = any(${sql.array([...deleted], "text")})
            `,
        failed.length === 0
          ? Effect.void
          : db`
              update object_deletions o
              set attempts = o.attempts + 1, last_error = f.error
              from unnest(
                ${sql.array(
                  failed.map(([key]) => key ?? ""),
                  "text"
                )}::text[],
                ${sql.array(
                  failed.map(([, error]) => error ?? ""),
                  "text"
                )}::text[]
              ) as f(key, error)
              where o.storage_key = f.key
            `
      );

    const drainOnce = (retry: boolean) =>
      Effect.gen(function* () {
        let after: Cursor | null = null;
        let total: DrainResult = { deleted: 0, failed: 0, kept: 0 };

        for (;;) {
          const rows: readonly Claimed[] = yield* claim(retry, after);
          const last = rows.at(-1);

          if (last === undefined) {
            return total;
          }

          const keys = rows.flatMap((row) => (row.referenced ? [] : [row.key]));
          const results = yield* storage.delete(keys);
          const deleted = results.flatMap((r) => (r.ok ? [r.key] : []));

          const failed = results.flatMap((r) =>
            r.ok ? [] : [[r.key, r.error.message]]
          );

          yield* settle(deleted, failed);

          for (const result of results) {
            if (!result.ok) {
              yield* Effect.logWarning("S3 delete failed", {
                err: result.error.cause,
                key: result.key,
              });
            }
          }

          total = {
            deleted: total.deleted + deleted.length,
            failed: total.failed + failed.length,
            kept: total.kept + rows.length - keys.length,
          };
          after = { createdAt: last.createdAt, key: last.key };
        }
      });

    const drain = (options?: { readonly retry?: boolean }) =>
      draining.withPermit(drainOnce(options?.retry === true));

    yield* Queue.take(signal).pipe(
      Effect.andThen(drain()),
      Effect.catchCause((cause) =>
        Effect.logError("Draining object deletions failed", cause)
      ),
      Effect.forever,
      Effect.forkScoped
    );

    yield* Effect.addFinalizer(() =>
      draining
        .withPermit(Effect.void)
        .pipe(Effect.timeout("5 seconds"), Effect.ignore)
    );

    return ObjectDeletions.of({
      drain,
      enqueue: (keys) =>
        keys.length === 0
          ? Effect.void
          : Effect.asVoid(db`
              insert into object_deletions (storage_key)
              select unnest(${sql.array([...keys], "text")}::text[])
              on conflict (storage_key) do nothing
            `),
      wake: Effect.sync(() => {
        Queue.offerUnsafe(signal, true);
      }),
    });
  })
);

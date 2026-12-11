import { Context, Effect, Layer, Queue, Semaphore } from "effect";

import { Db, sql } from "~/server/db/db";
import type { Database, SqlError } from "~/server/db/db";
import { Storage } from "~/server/storage/storage";

const batchSize = 25;

export interface DrainResult {
  readonly deleted: number;
  readonly failed: number;
  readonly kept: number;
}

interface Claimed {
  readonly createdAt: string;
  readonly key: string;
}

interface Cursor {
  readonly createdAt: string;
  readonly key: string;
}

interface Batch extends DrainResult {
  readonly cursor: Cursor;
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

const leaseSeconds = 300;

const keyLocks = (keys: readonly string[]) => sql.array([...keys], "text");

const candidates = (tx: Database, retry: boolean, after: Cursor | null) =>
  tx<Claimed>`
    select o.storage_key as key, o.created_at::text as "createdAt"
    from object_deletions o
    where (${retry} or o.attempts = 0)
      and (o.claimed_until is null or o.claimed_until < now())
      and (${after === null}
        or (o.created_at, o.storage_key)
          > (${after?.createdAt ?? null}::timestamptz, ${after?.key ?? null}::text))
    order by o.created_at, o.storage_key
    limit ${batchSize}
  `;

const leaseRows = (tx: Database, retry: boolean, keys: readonly string[]) =>
  tx<{ key: string }>`
    with batch as (
      select o.storage_key from object_deletions o
      where o.storage_key = any(${keyLocks(keys)})
        and (${retry} or o.attempts = 0)
        and (o.claimed_until is null or o.claimed_until < now())
      for update of o skip locked
    )
    update object_deletions o
    set claimed_until = now() + make_interval(secs => ${leaseSeconds})
    from batch b
    where o.storage_key = b.storage_key
    returning o.storage_key as key
  `;

const lockKeys = (tx: Database, keys: readonly string[]) =>
  tx`
    select pg_advisory_xact_lock(h) from (
      select distinct hashtextextended(k, 0) as h
      from unnest(${keyLocks(keys)}::text[]) as k
      order by h
    ) as ordered
  `;

const referencedKeys = (tx: Database, keys: readonly string[]) =>
  tx<{ key: string }>`
    select storage_key as key from attachments
    where storage_key = any(${keyLocks(keys)})
  `;

const dequeue = (tx: Database, keys: readonly string[]) =>
  keys.length === 0
    ? Effect.void
    : tx`
        delete from object_deletions
        where storage_key = any(${sql.array([...keys], "text")})
      `;

const recordFailures = (
  tx: Database,
  failed: readonly (readonly [string, string])[]
) =>
  failed.length === 0
    ? Effect.void
    : tx`
        update object_deletions o
        set attempts = o.attempts + 1, last_error = f.error,
          claimed_until = null
        from unnest(
          ${sql.array(
            failed.map(([key]) => key),
            "text"
          )}::text[],
          ${sql.array(
            failed.map(([, error]) => error),
            "text"
          )}::text[]
        ) as f(key, error)
        where o.storage_key = f.key
      `;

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

    const lease = (retry: boolean, after: Cursor | null) =>
      Effect.provideService(
        db.transaction(
          Effect.gen(function* () {
            const tx = yield* Db;
            const rows = yield* candidates(tx, retry, after);

            if (rows.length === 0) {
              return { keep: [], remove: [], rows };
            }

            yield* lockKeys(
              tx,
              rows.map((row) => row.key)
            );

            const leased = new Set(
              (yield* leaseRows(
                tx,
                retry,
                rows.map((row) => row.key)
              )).map(({ key }) => key)
            );

            const keys: string[] = [];

            for (const { key } of rows) {
              if (leased.has(key)) {
                keys.push(key);
              }
            }

            const referenced = new Set(
              keys.length === 0
                ? []
                : (yield* referencedKeys(tx, keys)).map(({ key }) => key)
            );

            yield* dequeue(tx, [...referenced]);

            return {
              keep: [...referenced],
              remove: keys.filter((key) => !referenced.has(key)),
              rows,
            };
          })
        ),
        Db,
        db
      );

    const acknowledge = (
      deleted: readonly string[],
      failed: readonly (readonly [string, string])[]
    ) =>
      Effect.provideService(
        db.transaction(
          Effect.gen(function* () {
            const tx = yield* Db;

            yield* dequeue(tx, deleted);
            yield* recordFailures(tx, failed);
          })
        ),
        Db,
        db
      );

    const drainBatch = (
      retry: boolean,
      after: Cursor | null
    ): Effect.Effect<Batch | null, SqlError> =>
      Effect.gen(function* () {
        const { keep, remove, rows } = yield* lease(retry, after);
        const last = rows.at(-1);

        if (last === undefined) {
          return null;
        }

        const results =
          remove.length === 0 ? [] : yield* storage.delete(remove);

        const deleted = results.flatMap((r) => (r.ok ? [r.key] : []));

        const failed = results.flatMap((r) =>
          r.ok ? [] : [[r.key, r.error.message] as const]
        );

        yield* acknowledge(deleted, failed);

        for (const result of results) {
          if (!result.ok) {
            yield* Effect.logWarning("S3 delete failed", {
              err: result.error.cause,
              key: result.key,
            });
          }
        }

        return {
          cursor: { createdAt: last.createdAt, key: last.key },
          deleted: deleted.length,
          failed: failed.length,
          kept: keep.length,
        };
      });

    const drainOnce = (retry: boolean) =>
      Effect.gen(function* () {
        let after: Cursor | null = null;
        let total: DrainResult = { deleted: 0, failed: 0, kept: 0 };

        for (;;) {
          const batch: Batch | null = yield* drainBatch(retry, after);

          if (batch === null) {
            return total;
          }

          total = {
            deleted: total.deleted + batch.deleted,
            failed: total.failed + batch.failed,
            kept: total.kept + batch.kept,
          };
          after = batch.cursor;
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
              with wanted as (
                select distinct k from unnest(${keyLocks(keys)}::text[]) as k
              ),
              locked as (
                select k, pg_advisory_xact_lock(hashtextextended(k, 0)) as lock
                from (select k from wanted order by hashtextextended(k, 0)) as ordered
                offset 0
              )
              insert into object_deletions (storage_key)
              select k from locked
              on conflict (storage_key) do nothing
            `),
      wake: Effect.sync(() => {
        Queue.offerUnsafe(signal, true);
      }),
    });
  })
);

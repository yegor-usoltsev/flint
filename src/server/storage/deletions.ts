import { Context, Effect, Layer, Queue, Semaphore } from "effect";

import { Db, sql } from "~/server/db/db";
import type { SqlError } from "~/server/db/db";
import { redactText } from "~/server/redact";
import { Storage } from "~/server/storage/storage";

const batchSize = 25;

export const uploadGraceSeconds = 3600;

export interface DrainResult {
  readonly deleted: number;
  readonly failed: number;
  readonly kept: number;
}

export interface Deletions {
  readonly discardPrefix: (prefix: string) => Effect.Effect<void, SqlError>;
  readonly drain: (options?: {
    readonly retry?: boolean;
  }) => Effect.Effect<DrainResult, SqlError>;
  readonly enqueue: (keys: readonly string[]) => Effect.Effect<void, SqlError>;
  readonly intend: (key: string) => Effect.Effect<void, SqlError>;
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

    const doom = Effect.gen(function* () {
      const tx = yield* Db;

      const due = yield* tx<{ key: string }>`
        select storage_key as key from object_deletions
        where not doomed and not_before <= now()
        order by storage_key
        limit ${batchSize}
        for update skip locked
      `;

      if (due.length === 0) {
        return { doomed: 0, kept: 0 };
      }

      const keys = sql.array(
        due.map(({ key }) => key),
        "text"
      );

      const [counts] = yield* tx<{ doomed: number; kept: number }>`
        with kept as (
          delete from object_deletions o
          where o.storage_key = any(${keys})
            and exists (select 1 from attachments a where a.storage_key = o.storage_key)
          returning o.storage_key
        ),
        doomed as (
          update object_deletions o set doomed = true
          where o.storage_key = any(${keys})
            and not exists (select 1 from attachments a where a.storage_key = o.storage_key)
          returning o.storage_key
        )
        select (select count(*) from doomed)::int as doomed,
          (select count(*) from kept)::int as kept
      `;

      return counts ?? { doomed: 0, kept: 0 };
    }).pipe(db.transaction, Effect.provideService(Db, db));

    const doomAll = Effect.gen(function* () {
      let kept = 0;

      for (;;) {
        const batch = yield* doom;

        kept += batch.kept;

        if (batch.doomed + batch.kept === 0) {
          return kept;
        }
      }
    });

    const doomedAfter = (retry: boolean, after: string) =>
      db<{ key: string }>`
        select storage_key as key from object_deletions
        where doomed and deleted_at is null and (${retry} or attempts = 0)
          and storage_key > ${after}
        order by storage_key
        limit ${batchSize}
      `;

    const settle = Effect.fn("settle")(function* (keys: readonly string[]) {
      const results = yield* storage.delete(keys);
      const deleted = results.flatMap((r) => (r.ok ? [r.key] : []));
      const failed = results.flatMap((r) => (r.ok ? [] : [r]));

      if (deleted.length > 0) {
        yield* db`
          update object_deletions set deleted_at = now()
          where storage_key = any(${sql.array(deleted, "text")})
        `;
      }

      for (const { error, key } of failed) {
        yield* Effect.logWarning("S3 delete failed", { err: error.cause, key });
        yield* db`
          update object_deletions
          set attempts = attempts + 1, last_error = ${redactText(error.message)}
          where storage_key = ${key}
        `;
      }

      return { deleted: deleted.length, failed: failed.length };
    });

    const drainOnce = (retry: boolean) =>
      Effect.gen(function* () {
        const kept = yield* doomAll;
        let after = "";
        let deleted = 0;
        let failed = 0;

        for (;;) {
          const keys = (yield* doomedAfter(retry, after)).map(({ key }) => key);
          const last = keys.at(-1);

          if (last === undefined) {
            return { deleted, failed, kept } satisfies DrainResult;
          }

          const settled = yield* settle(keys);

          deleted += settled.deleted;
          failed += settled.failed;
          after = last;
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

    const upsert = (key: string, delaySeconds: number) =>
      db`
        insert into object_deletions (storage_key, not_before)
        values (${key}, now() + make_interval(secs => ${delaySeconds}))
        on conflict (storage_key) do update
        set not_before = excluded.not_before, deleted_at = null
        where not object_deletions.doomed
          or object_deletions.deleted_at is not null
      `;

    return ObjectDeletions.of({
      discardPrefix: (prefix) =>
        Effect.asVoid(db`
          update object_deletions set not_before = now()
          where not doomed and starts_with(storage_key, ${prefix})
        `),
      drain,
      enqueue: (keys) =>
        Effect.forEach(new Set(keys), (key) => upsert(key, 0), {
          discard: true,
        }),
      intend: (key) => Effect.asVoid(upsert(key, uploadGraceSeconds)),
      wake: Effect.sync(() => {
        Queue.offerUnsafe(signal, true);
      }),
    });
  })
);

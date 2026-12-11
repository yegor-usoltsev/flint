import { SQL } from "bun";
import type { TransactionSQL } from "bun";
import {
  Context,
  Data,
  Effect,
  Exit,
  Layer,
  Option,
  Schema,
  Semaphore,
} from "effect";

import { Config } from "~/server/config";

export class SqlError extends Data.TaggedError("SqlError")<{
  readonly cause: unknown;
  readonly code: string | undefined;
  readonly constraint: string | undefined;
  readonly errno: string | undefined;
  readonly message: string;
}> {}

const PostgresErrorFields = Schema.Struct({
  code: Schema.optional(Schema.String),
  constraint: Schema.optional(Schema.String),
  errno: Schema.optional(Schema.String),
});

const decodeErrorFields = Schema.decodeUnknownOption(PostgresErrorFields);

export const toSqlError = (cause: unknown) => {
  const fields = Option.getOrUndefined(decodeErrorFields(cause));

  return new SqlError({
    cause,
    code: fields?.code,
    constraint: fields?.constraint,
    errno: fields?.errno,
    message: cause instanceof Error ? cause.message : String(cause),
  });
};

export const isUniqueViolation = (error: SqlError, constraint?: string) =>
  error.errno === "23505" &&
  (constraint === undefined || error.constraint === constraint);

export const onUniqueViolation =
  <B, E2, R2>(
    handle: (error: SqlError) => Effect.Effect<B, E2, R2>,
    constraint?: string
  ) =>
  <A, E, R>(self: Effect.Effect<A, E | SqlError, R>) =>
    Effect.catchIf(
      self,
      (error): error is SqlError =>
        error instanceof SqlError && isUniqueViolation(error, constraint),
      handle
    );

export const sql = new SQL("postgres://fragments.invalid/fragments", {
  max: 1,
});

export const makePool = (url: string, max = 10) =>
  new SQL(url, {
    connection: {
      idle_in_transaction_session_timeout: "10s",
      lock_timeout: "5s",
    },
    max,
  });

type Hook = Effect.Effect<void, unknown>;

interface Frame {
  ended: boolean;
  readonly hooks: Hook[];
  readonly lock: Semaphore.Semaphore;
  readonly tx: TransactionSQL;
}

const HeldFrames = Context.Reference<ReadonlySet<Frame>>(
  "flint/Db/HeldFrames",
  {
    defaultValue: () => new Set(),
  }
);

const exclusive =
  (frame: Frame | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    frame === undefined
      ? effect
      : Effect.flatMap(HeldFrames, (held) =>
          held.has(frame) ? effect : Semaphore.withPermit(frame.lock, effect)
        );

const holding =
  (frame: Frame) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(HeldFrames, (held) =>
      Effect.provideService(effect, HeldFrames, new Set([...held, frame]))
    );

export interface Database {
  <Row = never>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Effect.Effect<Row[], SqlError>;
  readonly afterCommit: <R = never>(
    effect: Effect.Effect<void, unknown, R>
  ) => Effect.Effect<void, never, R>;
  readonly transaction: <A, E, R>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | SqlError, R>;
}

export class Db extends Context.Service<Db, Database>()("flint/Db") {
  static readonly afterCommit = <R = never>(
    effect: Effect.Effect<void, unknown, R>
  ) => Effect.flatMap(Db, (db) => db.afterCommit(effect));

  static readonly transaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(Db, (db) => db.transaction(effect));
}

export class DbPool extends Context.Service<DbPool, SQL>()("flint/DbPool") {}

const runHook = <R>(hook: Effect.Effect<void, unknown, R>) =>
  Effect.catchCause(hook, (cause) =>
    Effect.logError("afterCommit hook failed", cause)
  );

const runHooks = (hooks: readonly Hook[]) =>
  Effect.forEach(hooks, runHook, { discard: true });

const escaped = () =>
  Effect.die(
    new Error(
      "A transaction's Db was used after the transaction ended; start background work with afterCommit"
    )
  );

const settleQuery = async <Row>(
  pending: Promise<Row[]>,
  resume: (effect: Effect.Effect<Row[], SqlError>) => void
) => {
  let rows: Row[];

  try {
    rows = [...(await pending)];
  } catch (error) {
    resume(Effect.fail(toSqlError(error)));

    return;
  }

  resume(Effect.succeed(rows));
};

const runQuery = <Row>(
  client: SQL,
  strings: TemplateStringsArray,
  values: unknown[]
) =>
  Effect.callback<Row[], SqlError>((resume) => {
    const pending = client<Row[]>(strings, ...values);

    void settleQuery(pending, resume);

    return Effect.sync(() => {
      void pending.cancel();
    });
  });

const query =
  (client: SQL, frame: Frame | undefined) =>
  <Row>(strings: TemplateStringsArray, ...values: unknown[]) =>
    exclusive(frame)(
      Effect.suspend(() =>
        frame?.ended === true
          ? escaped()
          : runQuery<Row>(client, strings, values)
      )
    );

const rollback = new Error("Flint rolled the transaction back");

type Open = (body: (tx: TransactionSQL) => Promise<void>) => Promise<void>;

type Settlement =
  | { readonly committed: true }
  | { readonly committed: false; readonly error: unknown };

const settle = async (
  open: Open,
  client: PromiseWithResolvers<TransactionSQL>,
  outcome: Promise<boolean>
): Promise<Settlement> => {
  try {
    await open(async (tx) => {
      client.resolve(tx);

      if (!(await outcome)) {
        throw rollback;
      }
    });

    return { committed: true };
  } catch (error) {
    client.reject(error);
    await client.promise.catch(() => null);

    return { committed: false, error };
  }
};

const openTransaction = <A, E, R>(
  open: Open,
  effect: Effect.Effect<A, E, R>,
  bind: (frame: Frame) => Database,
  committed: (hooks: readonly Hook[]) => Effect.Effect<void>
): Effect.Effect<A, E | SqlError, R> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const client = Promise.withResolvers<TransactionSQL>();
      const outcome = Promise.withResolvers<boolean>();
      const settled = settle(open, client, outcome.promise);

      const ready = yield* Effect.exit(
        restore(
          Effect.tryPromise({
            catch: toSqlError,
            try: async () => await client.promise,
          })
        )
      );

      if (Exit.isFailure(ready)) {
        outcome.resolve(false);
        yield* Effect.promise(async () => await settled);

        return yield* Effect.failCause(ready.cause);
      }

      const frame: Frame = {
        ended: false,
        hooks: [],
        lock: Semaphore.makeUnsafe(1),
        tx: ready.value,
      };

      const exit = yield* Effect.exit(
        restore(Effect.provideService(effect, Db, bind(frame)))
      );

      frame.ended = true;
      outcome.resolve(Exit.isSuccess(exit));

      const result = yield* Effect.promise(async () => await settled);

      if (Exit.isFailure(exit)) {
        return yield* exit;
      }

      if (!result.committed) {
        return yield* Effect.fail(toSqlError(result.error));
      }

      yield* committed(frame.hooks);

      return exit.value;
    })
  );

const joinHooks = (frame: Frame) => (hooks: readonly Hook[]) =>
  Effect.sync(() => {
    frame.hooks.push(...hooks);
  });

const transactionDb = (frame: Frame): Database =>
  Object.assign(query(frame.tx, frame), {
    afterCommit: <R>(hook: Effect.Effect<void, unknown, R>) =>
      Effect.flatMap(Effect.context<R>(), (context) =>
        Effect.suspend(() => {
          if (frame.ended) {
            return escaped();
          }

          frame.hooks.push(Effect.provideContext(hook, context));

          return Effect.void;
        })
      ),
    transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      exclusive(frame)(
        Effect.suspend(() =>
          frame.ended
            ? escaped()
            : openTransaction(
                async (body) => {
                  await frame.tx.savepoint(body);
                },
                holding(frame)(effect),
                transactionDb,
                joinHooks(frame)
              )
        )
      ),
  });

const poolDb = (pool: SQL): Database =>
  Object.assign(query(pool, undefined), {
    afterCommit: <R>(hook: Effect.Effect<void, unknown, R>) =>
      Effect.uninterruptible(runHook(hook)),
    transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      openTransaction(
        async (body) => {
          await pool.begin(body);
        },
        effect,
        transactionDb,
        runHooks
      ),
  });

export const DbPoolLayer = Layer.effect(
  DbPool,
  Effect.acquireRelease(
    Effect.map(Config, (config) => makePool(config.databaseUrl)),
    (pool) =>
      Effect.promise(async () => {
        await pool.close({ timeout: 5 });
      })
  )
);

export const DbFromPool = Layer.effect(Db, Effect.map(DbPool, poolDb));

export const DbLayer = DbFromPool.pipe(Layer.provideMerge(DbPoolLayer));

type JsonDate<Value> = Value extends Date ? string : Value;

export type JsonDates<Row> = { [Key in keyof Row]: JsonDate<Row[Key]> };

export const jsonDates = <Row extends object>(row: Row) => {
  const copy = Object.fromEntries(
    Object.entries(row).map(([key, value]: [string, unknown]) => [
      key,
      value instanceof Date ? value.toISOString() : value,
    ])
  );

  // SAFETY: only the Date values changed, each into its ISO string.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- See the SAFETY note.
  return copy as JsonDates<Row>;
};

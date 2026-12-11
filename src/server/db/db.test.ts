import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  expectTypeOf,
  test,
} from "bun:test";

import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
  Schedule,
} from "effect";

import { Config } from "~/server/config";
import {
  Db,
  DbFromPool,
  DbPool,
  jsonDates,
  makePool,
  onUniqueViolation,
  SqlError,
  sql,
} from "~/server/db/db";

import { runTest, testRuntime } from "../../../test/runtime";

const insert = (label: string) =>
  Effect.gen(function* () {
    const db = yield* Db;

    yield* db`insert into db_service_test (label) values (${label})`;
  });

const recorder = (fired: string[]) => (name: string) =>
  Effect.sync(() => {
    fired.push(name);
  });

const labels = Effect.gen(function* () {
  const db = yield* Db;

  const rows = yield* db<{ label: string }>`
    select label from db_service_test order by id
  `;

  return rows.map((row) => row.label);
});

beforeAll(async () => {
  await runTest(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* db`
        create table if not exists db_service_test (
          id serial primary key,
          label text not null unique
        )
      `;
    })
  );
});

beforeEach(async () => {
  await runTest(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* db`truncate db_service_test`;
    })
  );
});

afterAll(async () => {
  await runTest(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* db`drop table if exists db_service_test`;
    })
  );
});

test("a helper's write inside a failed transaction is rolled back", async () => {
  const exit = await testRuntime.runPromiseExit(
    Db.transaction(
      Effect.gen(function* () {
        yield* insert("kept?");

        return yield* Effect.fail("boom" as const);
      })
    )
  );

  expect(exit).toEqual(Exit.fail("boom"));
  expect(await runTest(labels)).toEqual([]);
});

test("a defect inside a transaction rolls it back", async () => {
  const exit = await testRuntime.runPromiseExit(
    Db.transaction(
      Effect.gen(function* () {
        yield* insert("kept?");

        return yield* Effect.die(new Error("bug"));
      })
    )
  );

  expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBeTrue();
  expect(await runTest(labels)).toEqual([]);
});

test("three times the pool size of concurrent transactions that call helpers all finish", async () => {
  const count = 30;

  await runTest(
    Effect.all(
      Array.from({ length: count }, (_, index) =>
        Db.transaction(
          Effect.gen(function* () {
            yield* insert(`row ${index}`);
            yield* Effect.sleep(20);

            return yield* labels;
          })
        )
      ),
      { concurrency: "unbounded" }
    ).pipe(Effect.timeout("10 seconds"))
  );

  expect(await runTest(labels)).toHaveLength(count);
});

test("afterCommit runs once after commit, never on rollback, and at once outside a transaction", async () => {
  const fired: string[] = [];

  const record = recorder(fired);

  await runTest(
    Db.transaction(
      Effect.gen(function* () {
        yield* insert("a");
        yield* Db.afterCommit(record("committed"));

        expect(fired).toEqual([]);
      })
    )
  );

  expect(fired).toEqual(["committed"]);

  await testRuntime.runPromiseExit(
    Db.transaction(
      Effect.gen(function* () {
        yield* Db.afterCommit(record("rolled back"));

        return yield* Effect.fail("boom");
      })
    )
  );

  await runTest(Db.afterCommit(record("now")));

  expect(fired).toEqual(["committed", "now"]);
});

test("a failing afterCommit hook neither fails the transaction nor skips later hooks", async () => {
  const fired: string[] = [];

  const result = await runTest(
    Db.transaction(
      Effect.gen(function* () {
        yield* insert("a");
        yield* Db.afterCommit(Effect.fail(new Error("hook failed")));
        yield* Db.afterCommit(
          Effect.sync(() => {
            fired.push("second");
          })
        );

        return "done";
      })
    )
  );

  expect(result).toBe("done");
  expect(fired).toEqual(["second"]);
  expect(await runTest(labels)).toEqual(["a"]);
});

test("a nested transaction is a savepoint: a recovered inner failure drops only the inner writes and hooks", async () => {
  const fired: string[] = [];

  const record = recorder(fired);

  await runTest(
    Db.transaction(
      Effect.gen(function* () {
        yield* insert("outer before");
        yield* Db.afterCommit(record("outer before"));

        const inner = yield* Effect.flip(
          Db.transaction(
            Effect.gen(function* () {
              yield* insert("inner");
              yield* Db.afterCommit(record("inner"));

              return yield* Effect.fail("inner failed" as const);
            })
          )
        );

        expect(inner).toBe("inner failed");

        yield* insert("outer after");
        yield* Db.afterCommit(record("outer after"));
      })
    )
  );

  expect(await runTest(labels)).toEqual(["outer before", "outer after"]);
  expect(fired).toEqual(["outer before", "outer after"]);
});

test("a nested transaction that succeeds keeps its writes and hands its hooks to the outer one in order", async () => {
  const fired: string[] = [];

  const record = recorder(fired);

  await runTest(
    Db.transaction(
      Effect.gen(function* () {
        yield* insert("outer");
        yield* Db.afterCommit(record("outer before"));
        yield* Db.transaction(
          Effect.gen(function* () {
            yield* insert("inner");
            yield* Db.afterCommit(record("inner"));
          })
        );

        expect(fired).toEqual([]);

        yield* Db.afterCommit(record("outer after"));
      })
    )
  );

  expect(await runTest(labels)).toEqual(["outer", "inner"]);
  expect(fired).toEqual(["outer before", "inner", "outer after"]);
});

test("concurrent nested transactions and queries of one transaction do not share a savepoint", async () => {
  const fired: string[] = [];

  const record = recorder(fired);

  await runTest(
    Db.transaction(
      Effect.gen(function* () {
        const opened = yield* Deferred.make<true>();

        const failing = Db.transaction(
          Effect.gen(function* () {
            yield* insert("failed");
            yield* Db.afterCommit(record("failed"));
            yield* Deferred.succeed(opened, true);
            yield* Effect.sleep(50);

            return yield* Effect.fail("inner failed" as const);
          })
        ).pipe(Effect.flip);

        const sibling = Effect.andThen(
          Deferred.await(opened),
          Db.transaction(
            Effect.andThen(insert("sibling"), Db.afterCommit(record("sibling")))
          )
        );

        const plain = Effect.andThen(Deferred.await(opened), insert("plain"));

        yield* Effect.all([failing, sibling, plain], {
          concurrency: "unbounded",
        });
      })
    ).pipe(Effect.timeout("5 seconds"))
  );

  const rows = await runTest(labels);

  expect(rows.toSorted()).toEqual(["plain", "sibling"]);
  expect(fired).toEqual(["sibling"]);
});

test("a Db captured outside a nested transaction still works inside it", async () => {
  await runTest(
    Db.transaction(
      Effect.gen(function* () {
        const outer = yield* Db;

        yield* Db.transaction(
          Effect.gen(function* () {
            yield* outer`insert into db_service_test (label) values ('captured')`;
            yield* outer.transaction(insert("captured nested"));
          })
        );
      })
    ).pipe(Effect.timeout("5 seconds"))
  );

  expect(await runTest(labels)).toEqual(["captured", "captured nested"]);
});

test("an outer rollback discards a nested transaction that succeeded", async () => {
  const fired: string[] = [];

  await testRuntime.runPromiseExit(
    Db.transaction(
      Effect.gen(function* () {
        yield* Db.transaction(
          Effect.gen(function* () {
            yield* insert("inner");
            yield* Db.afterCommit(
              Effect.sync(() => {
                fired.push("inner");
              })
            );
          })
        );

        return yield* Effect.fail("outer failed");
      })
    )
  );

  expect(await runTest(labels)).toEqual([]);
  expect(fired).toEqual([]);
});

test("interrupting a transaction on a one-connection pool rolls it back, fires no hook and frees the connection", async () => {
  const pool = await runTest(
    Effect.map(Config, (config) => makePool(config.databaseUrl, 1))
  );

  const runtime = ManagedRuntime.make(
    DbFromPool.pipe(Layer.provide(Layer.succeed(DbPool, pool)))
  );

  try {
    const fired: string[] = [];
    const inserted = Deferred.makeUnsafe<true>();
    const barrier = Deferred.makeUnsafe<true>();

    const fiber = runtime.runFork(
      Db.transaction(
        Effect.gen(function* () {
          yield* insert("interrupted");
          yield* Db.afterCommit(
            Effect.sync(() => {
              fired.push("hook");
            })
          );
          yield* Deferred.succeed(inserted, true);
          yield* Deferred.await(barrier);
        })
      )
    );

    await runtime.runPromise(Deferred.await(inserted));
    await runtime.runPromise(Fiber.interrupt(fiber));
    await runtime.runPromise(Deferred.succeed(barrier, true));

    const after = await runtime.runPromise(
      Db.transaction(labels).pipe(Effect.timeout("3 seconds"))
    );

    expect(after).toEqual([]);
    expect(fired).toEqual([]);
  } finally {
    await runtime.dispose();
    await pool.close();
  }
});

test("interrupting a running query cancels it", async () => {
  const started = performance.now();

  const fiber = testRuntime.runFork(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* db`select pg_sleep(5)`;
    })
  );

  await Bun.sleep(100);
  await testRuntime.runPromise(Fiber.interrupt(fiber));

  expect(performance.now() - started).toBeLessThan(2000);

  const sleeping = Effect.gen(function* () {
    const db = yield* Db;

    const rows = yield* db<{ count: number }>`
      select count(*)::int as count from pg_stat_activity
      where datname = current_database()
        and query = 'select pg_sleep(5)' and state = 'active'
    `;

    return rows[0]?.count;
  });

  expect(
    await runTest(
      sleeping.pipe(
        Effect.repeat({
          schedule: Schedule.spaced("20 millis"),
          until: (count) => count === 0,
        }),
        Effect.timeout("1 second")
      )
    )
  ).toBe(0);
});

test("afterCommit hooks run even when the caller is interrupted right after commit", async () => {
  const fired: string[] = [];
  const bodyDone = Deferred.makeUnsafe<true>();

  const fiber = testRuntime.runFork(
    Db.transaction(
      Effect.gen(function* () {
        yield* insert("committed");
        yield* Db.afterCommit(Effect.sleep(50));
        yield* Db.afterCommit(
          Effect.sync(() => {
            fired.push("late hook");
          })
        );
        yield* Deferred.succeed(bodyDone, true);
      })
    )
  );

  await testRuntime.runPromise(Deferred.await(bodyDone));
  await testRuntime.runPromise(Fiber.interrupt(fiber));

  expect(fired).toEqual(["late hook"]);
  expect(await runTest(labels)).toEqual(["committed"]);
});

test("a transaction's Db used from a fiber that outlives it dies instead of reaching another connection", async () => {
  const fiber = await runTest(
    Db.transaction(
      Effect.forkDetach(
        Effect.gen(function* () {
          yield* Effect.sleep(50);

          return yield* labels;
        })
      )
    )
  );

  const exit = await testRuntime.runPromise(Fiber.await(fiber));

  expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBeTrue();
  expect(
    Cause.pretty(Exit.isFailure(exit) ? exit.cause : Cause.empty)
  ).toContain("used after the transaction ended");
});

test("a unique violation surfaces as SqlError and maps to a domain error", async () => {
  await runTest(insert("taken"));

  const error = await testRuntime.runPromise(Effect.flip(insert("taken")));

  expect(error).toBeInstanceOf(SqlError);
  expect(error.errno).toBe("23505");

  const mapped = await runTest(
    insert("taken").pipe(
      Effect.as("inserted" as const),
      onUniqueViolation(() => Effect.succeed("already taken" as const))
    )
  );

  expect(mapped).toBe("already taken");
});

test("fragments from the builder embed into queries of the pool and of a transaction", async () => {
  await runTest(insert("Mixed"));

  const rows = await runTest(
    Db.transaction(
      Effect.gen(function* () {
        const db = yield* Db;

        return yield* db<{ label: string }>`
          select label from db_service_test
          where ${sql`lower(label)`} = any(${sql.array(["mixed"], "text")})
        `;
      })
    )
  );

  expect(rows).toEqual([{ label: "Mixed" }]);
});

const unset = (): Date | null => null;

test("jsonDates turns every Date into its ISO string, nullable ones included, in value and type", () => {
  const row = jsonDates({ at: new Date(0), maybe: unset(), name: "x" });

  expectTypeOf(row).toEqualTypeOf<{
    at: string;
    maybe: string | null;
    name: string;
  }>();
  expect(row).toEqual({
    at: "1970-01-01T00:00:00.000Z",
    maybe: null,
    name: "x",
  });
});

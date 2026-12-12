import { expect, test } from "bun:test";

import { Cause, Effect, Layer } from "effect";
import type { Duration, Scope } from "effect";
import { TestClock } from "effect/testing";

import { cronJob, withCatchUp } from "~/server/jobs";

const underTestClock = async <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  await Effect.runPromise(
    effect.pipe(Effect.scoped, Effect.provide(TestClock.layer()))
  );

const advance = (duration: Duration.Input) =>
  TestClock.adjust(duration).pipe(
    Effect.andThen(Effect.yieldNow),
    Effect.andThen(Effect.yieldNow)
  );

const failureMessage = async (expression: string) => {
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Layer.build(
        cronJob("Broken", "FLINT_BROKEN_CRON", expression, Effect.void)
      )
    )
  );

  return exit._tag === "Failure" ? Cause.pretty(exit.cause) : "";
};

test("a job runs at each due minute without any HTTP traffic", async () => {
  let runs = 0;

  await underTestClock(
    Effect.gen(function* () {
      yield* Layer.build(
        cronJob(
          "Probe",
          "FLINT_PROBE_CRON",
          "* * * * *",
          Effect.sync(() => {
            runs += 1;
          })
        )
      );

      yield* advance("59 seconds");
      expect(runs).toBe(0);

      yield* advance("1 second");
      expect(runs).toBe(1);

      yield* advance("1 minute");
      expect(runs).toBe(2);
    })
  );
});

test("a slow job never overlaps itself", async () => {
  const events: string[] = [];

  await underTestClock(
    Effect.gen(function* () {
      yield* Layer.build(
        cronJob(
          "Slow",
          "FLINT_SLOW_CRON",
          "* * * * *",
          Effect.andThen(
            Effect.sync(() => {
              events.push("start");
            }),
            Effect.andThen(
              Effect.sleep("90 seconds"),
              Effect.sync(() => {
                events.push("end");
              })
            )
          )
        )
      );

      yield* advance("1 minute");
      yield* advance("1 minute");
      expect(events).toEqual(["start"]);

      yield* advance("30 seconds");
      expect(events).toEqual(["start", "end"]);
    })
  );
});

test("cron nicknames and the names Bun accepts schedule a job", async () => {
  let runs = 0;

  await underTestClock(
    Effect.gen(function* () {
      yield* Layer.build(
        Layer.mergeAll(
          cronJob(
            "Nickname",
            "FLINT_NICKNAME_CRON",
            "@hourly",
            Effect.sync(() => {
              runs += 1;
            })
          ),
          cronJob(
            "Sunday",
            "FLINT_SUNDAY_CRON",
            "0 0 * * 7",
            Effect.sync(() => {
              runs += 100;
            })
          )
        )
      );

      yield* advance("1 hour");
      expect(runs).toBe(1);
    })
  );
});

test("a schedule that is not a cron expression fails at startup and names the variable and the format", async () => {
  const expressions = ["every day", "61 * * * *", "* * * * * *", ""];
  const messages = await Promise.all(expressions.map(failureMessage));

  for (const [index, message] of messages.entries()) {
    expect(message).toContain("FLINT_BROKEN_CRON");
    expect(message).toContain(`"${expressions[index]}"`);
    expect(message).toContain("five fields");
    expect(message).toContain("@daily");
  }
});

test("a schedule that never fires fails at startup", async () => {
  expect(await failureMessage("0 0 31 2 *")).toContain("FLINT_BROKEN_CRON");
});

test("the embedding catch-up runs even when the storage sweep fails, and the sweep's failure still ends the job", async () => {
  let caughtUp = 0;

  const exit = await Effect.runPromiseExit(
    withCatchUp(
      Effect.fail("sweep failed"),
      Effect.sync(() => {
        caughtUp += 1;
      })
    )
  );

  expect(caughtUp).toBe(1);
  expect(exit._tag).toBe("Failure");

  const quiet = await Effect.runPromiseExit(
    withCatchUp(Effect.succeed("swept"), Effect.fail("backfill failed"))
  );

  expect(quiet._tag).toBe("Success");
});

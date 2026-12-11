import { expect, test } from "bun:test";

import { Effect, Layer } from "effect";

import { cronJob } from "~/server/jobs";

test("a due job runs once on a cold start without any HTTP traffic", async () => {
  let runs = 0;

  await Effect.runPromise(
    Effect.scoped(
      Effect.andThen(
        Layer.build(
          cronJob(
            "Probe",
            "* * * * * *",
            Effect.sync(() => {
              runs += 1;
            })
          )
        ),
        Effect.sleep("1100 millis")
      )
    )
  );

  expect(runs).toBeGreaterThanOrEqual(1);
  expect(runs).toBeLessThanOrEqual(2);
});

test("closing the scope waits for a job that is running, and a slow job never overlaps itself", async () => {
  const events: string[] = [];

  await Effect.runPromise(
    Effect.scoped(
      Effect.andThen(
        Layer.build(
          cronJob(
            "Slow",
            "* * * * * *",
            Effect.andThen(
              Effect.sync(() => {
                events.push("start");
              }),
              Effect.andThen(
                Effect.sleep("1500 millis"),
                Effect.sync(() => {
                  events.push("end");
                })
              )
            )
          )
        ),
        Effect.sleep("1500 millis")
      )
    )
  );

  expect(events).toEqual(["start", "end"]);
});

test("a schedule that is not a cron expression fails at startup", async () => {
  const exit = await Effect.runPromiseExit(
    Effect.scoped(Layer.build(cronJob("Broken", "every day", Effect.void)))
  );

  expect(exit._tag).toBe("Failure");
});

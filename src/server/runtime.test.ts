import { expect, test } from "bun:test";
import path from "node:path";

import { Effect } from "effect";

import { Db, DbPool } from "~/server/db/db";
import { CoreLayer, makeRuntime } from "~/server/runtime";

import { outcome } from "../../test/runtime";

test("disposing a runtime twice is safe, and no query reaches its pool afterwards", async () => {
  const runtime = makeRuntime(CoreLayer);

  const query = Effect.flatMap(
    Db,
    (db) => db<{ one: number }>`select 1 as one`
  );

  expect(await runtime.runPromise(query)).toEqual([{ one: 1 }]);

  const pool = await runtime.runPromise(DbPool);

  await Promise.all([runtime.dispose(), runtime.dispose()]);
  await runtime.dispose();

  expect(await outcome(runtime.runPromise(query))).toBe("rejected");
  expect(await outcome(pool`select 1`)).toBe("rejected");
});

test("shutdown of the process runtime is idempotent and closes the pool the old modules use", () => {
  const child = Bun.spawnSync(
    [
      "bun",
      path.join(import.meta.dir, "../../test/fixtures/runtime-shutdown.ts"),
    ],
    { env: process.env, stderr: "pipe", stdout: "pipe" }
  );

  expect(child.stderr.toString()).toBe("");
  expect(child.exitCode).toBe(0);
  expect(
    JSON.parse(child.stdout.toString().trim().split("\n").at(-1) ?? "")
  ).toEqual({
    before: [{ one: 1 }],
    pool: "rejected",
    runtime: "rejected",
  });
});

test("shutdown returns at its deadline even when a fiber refuses to stop", () => {
  const child = Bun.spawnSync(
    [
      "bun",
      path.join(
        import.meta.dir,
        "../../test/fixtures/runtime-shutdown-deadline.ts"
      ),
    ],
    { env: process.env, stderr: "pipe", stdout: "pipe" }
  );

  expect(child.exitCode).toBe(0);
  expect(
    JSON.parse(child.stdout.toString().trim().split("\n").at(-1) ?? "")
  ).toEqual({ withinDeadline: true });
});

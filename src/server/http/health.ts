import { Effect } from "effect";

import { build } from "~/lib/build";
import { Db } from "~/server/db/db";
import { appRuntime } from "~/server/runtime";
import { Storage } from "~/server/storage/storage";

type Status = "error" | "ok";

const cacheMs = 2000;

const probe = <E, R>(name: string, check: Effect.Effect<unknown, E, R>) =>
  check.pipe(
    Effect.timeout("3 seconds"),
    Effect.as<Status>("ok"),
    Effect.catchCause((cause) =>
      Effect.as(
        Effect.logError(`${name} health check failed`, cause),
        "error" as const
      )
    )
  );

const probeAll = Effect.all(
  {
    db: probe(
      "db",
      Effect.flatMap(Db, (db) => db`select 1`)
    ),
    s3: probe(
      "s3",
      Effect.flatMap(Storage, (storage) => storage.list({ maxKeys: 1 }))
    ),
  },
  { concurrency: "unbounded" }
);

let latest:
  | { at: number; health: Promise<{ db: Status; s3: Status }> }
  | undefined;

const reusable = (entry: { at: number }) => {
  const age = Date.now() - entry.at;

  return entry.at === Number.POSITIVE_INFINITY || (age >= 0 && age < cacheMs);
};

export const checkHealth = async () => {
  if (latest === undefined || !reusable(latest)) {
    const entry = {
      at: Number.POSITIVE_INFINITY,
      health: appRuntime().runPromise(probeAll),
    };

    latest = entry;
    void entry.health.finally(() => {
      entry.at = Date.now();
    });
  }

  return await latest.health;
};

export const healthResponse = Effect.promise(async () => {
  const health = await checkHealth();
  const up = Object.values(health).every((status) => status === "ok");

  return Response.json(
    { status: up ? "up" : "down", ...build, ...health },
    { headers: { "Cache-Control": "no-store" }, status: up ? 200 : 503 }
  );
});

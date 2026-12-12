import { beforeAll, expect, test } from "bun:test";

import { Cause, Effect, Exit, Layer, ManagedRuntime } from "effect";

import { Db } from "~/server/db/db";
import {
  ObjectDeletions,
  ObjectDeletionsLayer,
} from "~/server/storage/deletions";
import { findOrphans } from "~/server/storage/orphans";
import { Storage, StorageError } from "~/server/storage/storage";
import type { DeleteResult } from "~/server/storage/storage";

import { db } from "../../../test/db";
import { createUser, resetDatabase } from "../../../test/helpers";
import {
  createIssue,
  createProject,
  createWorkspace,
} from "../../../test/promises";
import { runTest } from "../../../test/runtime";

const modulus = 2_147_483_647;

const random = (seed: number) => {
  let state = Number(Bun.hash.wyhash(String(seed)) % BigInt(modulus - 1)) + 1;

  return () => {
    state = (state * 48_271) % modulus;

    return (state - 1) / (modulus - 1);
  };
};

type Roll = () => number;

type Upload = "committed" | "ended" | "inserting" | "intended" | "put";

type Initial = "empty" | "orphans" | "queued";

interface World {
  readonly bucket: Set<string>;
  readonly late: (() => void)[];
  readonly latePuts: Set<string>;
  readonly running: Promise<void>[];
  readonly uploads: Map<string, Upload>;
  readonly violations: string[];
}

const failure = (key: string) =>
  ({
    error: new StorageError({
      cause: new Error("simulated S3 failure"),
      key,
      message: "simulated S3 failure",
      operation: "delete",
    }),
    key,
    ok: false,
  }) satisfies DeleteResult;

const removeAll = (world: World, batch: readonly string[]) => {
  for (const key of batch) {
    world.bucket.delete(key);
  }
};

const bucketDelete = (world: World, roll: Roll) => (keys: Iterable<string>) =>
  Effect.promise(async () => {
    const mode = roll();
    const batch = [...keys];

    if (mode < 0.15) {
      return batch.map(failure);
    }

    if (mode < 0.3) {
      world.late.push(() => {
        removeAll(world, batch);
      });

      return batch.map(failure);
    }

    removeAll(world, batch);

    if (mode < 0.45) {
      const answered = Promise.withResolvers<undefined>();

      world.late.push(() => {
        answered.resolve(undefined);
      });
      await answered.promise;
    }

    return batch.map((key): DeleteResult => ({ key, ok: true }));
  });

type Process = Awaited<ReturnType<typeof startProcess>>;

const startProcess = async (world: World, roll: Roll) => {
  const [database, storage] = await runTest(Effect.all([Db, Storage]));

  const runtime = ManagedRuntime.make(
    ObjectDeletionsLayer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(Db, database),
          Layer.succeed(Storage, {
            ...storage,
            delete: bucketDelete(world, roll),
            list: ({ prefix = "", startAfter = "" }) => {
              const objects = [...world.bucket]
                .filter((key) => key.startsWith(prefix) && key > startAfter)
                .toSorted()
                .map((key) => ({ key, lastModified: new Date(0), size: 1 }));

              return Effect.succeed({
                objects: objects.slice(0, 2),
                truncated: objects.length > 2,
              });
            },
          })
        )
      )
    )
  );

  let killed = false;

  const exec = async <A>(
    effect: Effect.Effect<A, unknown, Db | ObjectDeletions | Storage>
  ) => {
    const exit = await runtime.runPromiseExit(effect);

    if (Exit.isSuccess(exit)) {
      return exit.value;
    }

    if (!(killed && Cause.hasInterruptsOnly(exit.cause))) {
      world.violations.push(`a call failed: ${Cause.pretty(exit.cause)}`);
    }

    return null;
  };

  return {
    kill: async () => {
      killed = true;
      await runtime.dispose();
    },
    report: async (prefix: string, queue: boolean) =>
      await exec(findOrphans({ prefix, queue })),
    run: async <A>(
      effect: (
        deletions: ObjectDeletions["Service"]
      ) => Effect.Effect<A, unknown>
    ) => await exec(Effect.flatMap(ObjectDeletions, effect)),
  };
};

const settleLate = (world: World) => {
  for (const deliver of world.late.splice(0)) {
    deliver();
  }
};

const quiesce = async (world: World) => {
  const all = Promise.allSettled(world.running).then(() => true);

  for (;;) {
    settleLate(world);

    // oxlint-disable-next-line no-await-in-loop -- Late answers keep arriving until every action settles.
    if (await Promise.race([all, Bun.sleep(5).then(() => false)])) {
      break;
    }
  }

  settleLate(world);
};

const committedRows = async (workspaceId: string) => {
  const rows = await db<{ key: string }[]>`
    select storage_key as key from attachments where workspace_id = ${workspaceId}
  `;

  return rows.map(({ key }) => key);
};

const checkRowsHaveObjects = async (world: World, workspaceId: string) => {
  for (const key of await committedRows(workspaceId)) {
    if (!world.bucket.has(key)) {
      world.violations.push(`committed row ${key} has no object`);
    }
  }
};

interface Run {
  readonly actor: { readonly userId: string };
  readonly inFlight: Map<string, PromiseWithResolvers<boolean>>;
  readonly issueId: string;
  readonly processes: Process[];
  readonly quiet: boolean;
  readonly roll: Roll;
  readonly workspaceId: string;
  readonly world: World;
}

const pick = <A>(roll: Roll, items: readonly A[]) =>
  items[Math.floor(roll() * items.length)];

const keysIn = (world: World, ...states: Upload[]) =>
  [...world.uploads].flatMap(([key, state]) =>
    states.includes(state) ? [key] : []
  );

const insertAttachment = async (
  sql: typeof db,
  { actor, issueId, workspaceId }: Run,
  key: string
) => {
  await sql`
  insert into attachments (
    id, workspace_id, issue_id, uploader_id, storage_key, filename,
    content_type, size_bytes
  ) values (
    ${Bun.randomUUIDv7()}, ${workspaceId}, ${issueId},
    ${actor.userId}, ${key}, 'x.txt', 'text/plain', 1
  )
`;
};

const graceEnds = async ({ workspaceId }: Run) => {
  await db`
    update object_deletions set not_before = now() - interval '1 second'
    where not doomed and starts_with(storage_key, ${workspaceId})
  `;
};

const expireTombstones = async ({ workspaceId }: Run) => {
  await db`
    delete from object_deletions
    where deleted_at is not null and starts_with(storage_key, ${workspaceId})
  `;
};

const startCommit = (run: Run) => {
  const { inFlight, processes, roll, world } = run;
  const key = pick(roll, keysIn(world, "put"));

  if (key === undefined) {
    return;
  }

  world.uploads.set(key, "inserting");

  const decision = Promise.withResolvers<boolean>();

  inFlight.set(key, decision);

  const insert = db.begin(async (tx) => {
    await insertAttachment(tx, run, key);

    if (!(await decision.promise)) {
      throw new Error("rolled back");
    }
  });

  world.running.push(
    (async () => {
      try {
        await insert;
        world.uploads.set(key, "committed");
      } catch {
        world.uploads.set(key, "ended");
        await processes[1]?.run((deletions) => deletions.enqueue([key]));
      }
    })()
  );
};

const actionsFor = (run: Run): Record<Action, () => Promise<void>> => {
  const { inFlight, processes, quiet, roll, workspaceId, world } = run;

  return {
    begin: async () => {
      const key = `${workspaceId}/${Bun.randomUUIDv7()}`;

      world.uploads.set(key, "intended");
      await processes[0]?.run((deletions) => deletions.intend(key));
    },
    commit: async () => {
      startCommit(run);
      await Promise.resolve();
    },
    compensate: async () => {
      const key = pick(roll, keysIn(world, "ended", "committed"));

      if (key !== undefined && !quiet) {
        await processes[1]?.run((deletions) => deletions.enqueue([key]));
        await processes[1]?.run((deletions) => deletions.wake);
      }
    },
    deleteAll: async () => {
      if (!quiet) {
        await db`delete from attachments where workspace_id = ${workspaceId}`;

        for (const key of keysIn(world, "committed")) {
          world.uploads.set(key, "ended");
        }
      }
    },
    deleteRow: async () => {
      const key = pick(roll, keysIn(world, "committed"));

      if (key !== undefined && !quiet) {
        await db`delete from attachments where storage_key = ${key}`;
        world.uploads.set(key, "ended");
      }
    },
    drain: async () => {
      const target = processes[Math.floor(roll() * 2)];
      const retry = roll() < 0.5;

      world.running.push(
        (async () => {
          await target?.run((deletions) => deletions.drain({ retry }));
        })()
      );
      await Bun.sleep(roll() < 0.5 ? 0 : 5);
    },
    duplicateWake: async () => {
      await processes[0]?.run((deletions) => deletions.wake);
      await processes[0]?.run((deletions) => deletions.wake);
    },
    finish: async () => {
      const [key] = [...inFlight.keys()].slice(
        Math.floor(roll() * inFlight.size)
      );

      if (key !== undefined) {
        inFlight.get(key)?.resolve(quiet || roll() < 0.7);
        inFlight.delete(key);
      }

      await Promise.resolve();
    },
    expireTombstones: async () => {
      await expireTombstones(run);
    },
    graceEnds: async () => {
      await graceEnds(run);
    },
    stall: async () => {
      const key = pick(roll, keysIn(world, "put"));

      if (key !== undefined) {
        await db`
          update object_deletions set not_before = now() - interval '1 second'
          where storage_key = ${key} and not doomed
        `;
        world.running.push(
          (async () => {
            await processes[0]?.run((deletions) => deletions.drain());
          })()
        );
        await Bun.sleep(5);
        await expireTombstones(run);
      }
    },
    kill: async () => {
      const index = Math.floor(roll() * 2);
      const old = processes[index];

      processes[index] = await startProcess(world, roll);
      await old?.kill();
    },
    late: async () => {
      const [deliver] = world.late.splice(
        Math.floor(roll() * world.late.length),
        1
      );

      deliver?.();
      await Promise.resolve();
    },
    put: async () => {
      const key = pick(roll, keysIn(world, "intended"));

      if (key !== undefined) {
        const [entry] = await db<{ doomed: boolean }[]>`
          select doomed from object_deletions where storage_key = ${key}
        `;

        if (entry === undefined || entry.doomed) {
          world.latePuts.add(key);
        }

        world.bucket.add(key);
        world.uploads.set(key, "put");
      }
    },
  };
};

const weights = [
  ["begin", 2],
  ["commit", 6],
  ["compensate", 2],
  ["deleteAll", 1],
  ["deleteRow", 2],
  ["drain", 3],
  ["duplicateWake", 1],
  ["finish", 5],
  ["expireTombstones", 1],
  ["graceEnds", 1],
  ["kill", 1],
  ["late", 2],
  ["put", 6],
  ["stall", 1],
] as const;

type Action = (typeof weights)[number][0];

const enabledFor = ({
  inFlight,
  quiet,
  world,
}: Run): Partial<Record<Action, () => boolean>> => ({
  commit: () => keysIn(world, "put").length > 0,
  compensate: () => !quiet && keysIn(world, "ended", "committed").length > 0,
  deleteAll: () => !quiet && keysIn(world, "committed").length > 0,
  deleteRow: () => !quiet && keysIn(world, "committed").length > 0,
  finish: () => inFlight.size > 0,
  late: () => world.late.length > 0,
  put: () => keysIn(world, "intended").length > 0,
  stall: () => keysIn(world, "put").length > 0,
});

const choose = (
  run: Run,
  enabled: Partial<Record<Action, () => boolean>>
): Action => {
  const names = weights.flatMap(([name, weight]): Action[] =>
    enabled[name]?.() === false
      ? []
      : Array.from({ length: weight }, () => name)
  );

  return pick(run.roll, names) ?? "drain";
};

const prepare = async (run: Run, initial: Initial) => {
  const { processes, workspaceId, world } = run;
  const fresh = () => `${workspaceId}/${Bun.randomUUIDv7()}`;

  const commitNow = async (key: string) => {
    await processes[0]?.run((deletions) => deletions.intend(key));
    world.bucket.add(key);
    await insertAttachment(db, run, key);
    world.uploads.set(key, "committed");
  };

  if (initial === "queued") {
    const [kept, garbage, doomed] = [fresh(), fresh(), fresh()];

    await commitNow(kept);
    await commitNow(fresh());
    world.bucket.add(garbage);
    world.bucket.add(doomed);
    await processes[0]?.run((deletions) => deletions.enqueue([kept, garbage]));
    await db`insert into object_deletions (storage_key, doomed) values (${doomed}, true)`;
  }

  if (initial === "orphans") {
    await commitNow(fresh());
    world.bucket.add(fresh());
    world.bucket.add(fresh());
  }
};

const checkQuiescence = async (run: Run) => {
  const { roll, workspaceId, world } = run;
  const rows = new Set(await committedRows(workspaceId));
  const leftovers = [...world.bucket].filter((key) => !rows.has(key));

  for (const key of leftovers) {
    if (!world.latePuts.has(key)) {
      world.violations.push(`object ${key} has no row at quiescence`);
    }
  }

  if (leftovers.length > 0) {
    const checker = await startProcess(world, roll);
    const found = await checker.report(`${workspaceId}/`, false);

    await checker.kill();

    for (const key of leftovers) {
      if (found?.orphans.includes(key) !== true) {
        world.violations.push(
          `late put ${key} is invisible to the orphan report`
        );
      }
    }
  }

  for (const key of rows) {
    if (!world.bucket.has(key)) {
      world.violations.push(`committed row ${key} has no object at quiescence`);
    }
  }

  const live = await db<{ key: string }[]>`
    select storage_key as key from object_deletions
    where deleted_at is null and starts_with(storage_key, ${workspaceId})
  `;

  if (live.length > 0) {
    world.violations.push(`${live.length} keys still queued at quiescence`);
  }
};

const finishRun = async (run: Run, initial: Initial, log: string[]) => {
  const { inFlight, processes, roll, workspaceId, world } = run;

  for (const decision of inFlight.values()) {
    decision.resolve(roll() < 0.7);
  }

  await quiesce(world);
  await checkRowsHaveObjects(world, workspaceId);

  if (initial === "orphans") {
    log.push("orphanReport");
    await processes[0]?.report(`${workspaceId}/`, true);
  }

  await graceEnds(run);
  world.running.push(
    ...processes.map(async (target) => {
      await target.kill();
    })
  );
  await quiesce(world);

  const healthy = await startProcess(world, () => 0.99);

  await healthy.run((deletions) => deletions.drain({ retry: true }));
  settleLate(world);
  await healthy.kill();
  await checkQuiescence(run);
};

let runs = 0;

const simulate = async (seed: number) => {
  runs += 1;

  const runNumber = runs;
  const roll = random(seed);
  const actor = { userId: await createUser(`sim${runNumber}`) };
  const slug = `sim-${runNumber}`;
  const workspace = await createWorkspace(actor, { name: "Sim", slug });
  const projectKey = `S${String(runNumber).padStart(4, "0")}`;

  await createProject(actor, slug, {
    color: "blue",
    key: projectKey,
    name: "S",
  });

  const issue = await createIssue(actor, projectKey, { title: "Files" });

  const world: World = {
    bucket: new Set(),
    late: [],
    latePuts: new Set(),
    running: [],
    uploads: new Map(),
    violations: [],
  };

  const processes = [
    await startProcess(world, roll),
    await startProcess(world, roll),
  ];

  const initial =
    (["empty", "queued", "orphans"] as const)[Math.floor(roll() * 3)] ??
    "empty";

  const run: Run = {
    actor,
    inFlight: new Map(),
    issueId: issue.id,
    processes,
    quiet: roll() < 0.3,
    roll,
    workspaceId: workspace.id,
    world,
  };

  const steps = 8 + Math.floor(roll() * 8);
  const actions = actionsFor(run);
  const enabled = enabledFor(run);
  const log: string[] = [initial];

  await prepare(run, initial);

  try {
    for (let step = 0; step < steps; step += 1) {
      const name = choose(run, enabled);

      log.push(name);
      // oxlint-disable-next-line no-await-in-loop -- Actions of one run happen in order.
      await actions[name]();
      // oxlint-disable-next-line no-await-in-loop -- The invariant holds after every action.
      await checkRowsHaveObjects(world, workspace.id);
    }

    await finishRun(run, initial, log);
  } catch (error) {
    world.violations.push(`the run failed: ${Bun.inspect(error)}`);
  } finally {
    for (const decision of run.inFlight.values()) {
      decision.resolve(false);
    }

    await Promise.allSettled(world.running);
    await Promise.all(
      processes.map(async (target) => {
        await target.kill();
      })
    );
  }

  return { log, quiet: run.quiet, violations: world.violations };
};

const seeds = (process.env["SIM_SEEDS"] ?? "")
  .split(",")
  .filter((seed) => seed !== "")
  .map(Number);

const runSeeds =
  seeds.length > 0
    ? seeds
    : [
        ...Array.from({ length: 12 }, (_, index) => index + 1),
        ...crypto.getRandomValues(new Uint32Array(12)),
      ];

beforeAll(async () => {
  await resetDatabase();
});

test("the outbox keeps every referenced object and deletes every other one, over random runs (replay with SIM_SEEDS)", async () => {
  const failed: string[] = [];

  for (const seed of runSeeds) {
    // oxlint-disable-next-line no-await-in-loop -- Runs share one database and go one at a time.
    const outcome = await Promise.race([
      simulate(seed),
      Bun.sleep(30_000).then(() => ({
        log: [],
        quiet: false,
        violations: ["did not reach quiescence within 30 seconds"],
      })),
    ]);

    if (outcome.violations.length > 0) {
      failed.push(
        `SIM_SEEDS=${seed} (${outcome.quiet ? "quiet" : "loud"}: ${outcome.log.join(" ")}): ${outcome.violations.join("; ")}`
      );
    }

    if (outcome.log.length === 0) {
      break;
    }
  }

  expect(failed).toEqual([]);
}, 600_000);

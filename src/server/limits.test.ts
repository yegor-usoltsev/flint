import { expect, mock, spyOn, test } from "bun:test";

import { Cause, Deferred, Effect, Exit, Fiber } from "effect";

import { checkHealth } from "~/server/http/health";
import { normalizeImage } from "~/server/images";
import { fairQueue, keyedSlots, perMinute } from "~/server/limits";

import {
  createUser,
  resetDatabase,
  sendApi,
  sessionCookieFor,
  stubGiteaUsers,
} from "../../test/helpers";
import { createProject, createWorkspace } from "../../test/promises";
import { s3 } from "../../test/s3";

const sleeping = (name: string, order: string[], during?: () => void) =>
  Effect.promise(async () => {
    during?.();
    await Bun.sleep(1);
    order.push(name);
  });

const run = async <A, E>(effect: Effect.Effect<A, E>) =>
  await Effect.runPromise(effect);

test("the image queue takes turns between users, so one user's backlog does not hold up another", async () => {
  const queue = fairQueue();
  const order: string[] = [];

  await run(
    Effect.all(
      [
        queue("alice", sleeping("alice 1", order)),
        queue("alice", sleeping("alice 2", order)),
        queue("alice", sleeping("alice 3", order)),
        queue("bob", sleeping("bob 1", order)),
      ],
      { concurrency: "unbounded" }
    )
  );

  expect(order).toEqual(["alice 1", "bob 1", "alice 2", "alice 3"]);
});

test("an account joining the image queue waits behind accounts already waiting", async () => {
  const queue = fairQueue();
  const order: string[] = [];
  const { promise: finished, resolve } = Promise.withResolvers<string[]>();

  const brings = new Map([
    ["alice 1", "carol"],
    ["carol", "dave"],
    ["dave", "erin"],
  ]);

  const task = (name: string): Effect.Effect<string> =>
    Effect.promise(async () => {
      const arriving = brings.get(name);

      if (arriving !== undefined) {
        void Effect.runPromise(queue(arriving, task(arriving)));
      }

      await Bun.sleep(1);
      order.push(name);

      if (order.length === 5) {
        resolve(order);
      }

      return name;
    });

  void Effect.runPromise(queue("alice", task("alice 1")));
  void Effect.runPromise(queue("alice", task("alice 2")));

  expect(await finished).toEqual([
    "alice 1",
    "carol",
    "alice 2",
    "dave",
    "erin",
  ]);
});

test("a per-minute allowance refills over the minute, per key", () => {
  let now = 0;
  const realNow = Date.now;

  Date.now = () => now;

  try {
    const allowed = perMinute(() => 2);

    expect([allowed("a"), allowed("a"), allowed("a"), allowed("b")]).toEqual([
      true,
      true,
      false,
      true,
    ]);

    now = 30_000;

    expect([allowed("a"), allowed("a")]).toEqual([true, false]);
  } finally {
    Date.now = realNow;
  }
});

test("a JSON body over 4 MB is refused before parsing, and a label list over 100 ids is invalid", async () => {
  await resetDatabase();
  stubGiteaUsers();

  const rootId = await createUser("root");

  await createWorkspace({ userId: rootId }, { name: "Acme", slug: "acme" });
  await createProject({ userId: rootId }, "acme", {
    color: "blue",
    key: "ENG",
    name: "E",
  });

  const auth = await sessionCookieFor(rootId);

  const post = async (body: { labelIds?: string[]; title: string }) =>
    await sendApi(auth, "POST", "/api/v1/projects/ENG/issues", { body });

  expect(await post({ title: "x".repeat(5 * 1024 * 1024) })).toMatchObject({
    body: { error: { code: "too_large" } },
    status: 413,
  });
  expect(
    await post({
      labelIds: Array.from({ length: 101 }, () => Bun.randomUUIDv7()),
      title: "Many labels",
    })
  ).toMatchObject({
    body: { error: { code: "invalid_request" } },
    status: 400,
  });
  expect(await post({ title: "Fine" })).toMatchObject({ status: 201 });
  mock.restore();
});

test("the health check reuses its result for two seconds, so a flood of probes costs one bucket listing", async () => {
  const realNow = Date.now;
  let now = realNow() + 10_000;
  const list = spyOn(s3, "list");

  Date.now = () => now;

  try {
    await Promise.all([checkHealth(), checkHealth(), checkHealth()]);
    now += 1999;
    await checkHealth();

    expect(list).toHaveBeenCalledTimes(1);

    now += 1;
    await checkHealth();

    expect(list).toHaveBeenCalledTimes(2);
  } finally {
    Date.now = realNow;
    mock.restore();
  }
});

test("a health result cached before the clock stepped back is not reused", async () => {
  const realNow = Date.now;
  const list = spyOn(s3, "list");

  Date.now = () => realNow() + 60_000;

  try {
    await checkHealth();
  } finally {
    Date.now = realNow;
  }

  try {
    await checkHealth();

    expect(list).toHaveBeenCalledTimes(2);
  } finally {
    mock.restore();
  }
});

test("a health probe slower than the cache window is shared until it settles, and gives up after three seconds", async () => {
  const realNow = Date.now;
  let now = realNow() + 60_000;

  const list = spyOn(s3, "list").mockImplementation(
    async () => await Promise.withResolvers<never>().promise
  );

  Date.now = () => now;

  try {
    const first = checkHealth();

    now += 2500;

    const second = checkHealth();

    expect(list).toHaveBeenCalledTimes(1);
    expect(await Promise.all([first, second])).toEqual([
      { db: "ok", s3: "error" },
      { db: "ok", s3: "error" },
    ]);

    now += 1999;
    await checkHealth();

    expect(list).toHaveBeenCalledTimes(1);
  } finally {
    Date.now = realNow;
    mock.restore();
  }
});

test("an account returning to an empty queue waits behind accounts already waiting", async () => {
  const queue = fairQueue();
  const order: string[] = [];
  const later: Promise<void>[] = [];

  await run(
    Effect.all(
      [
        queue("alice", sleeping("alice 1", order)),
        queue(
          "bob",
          sleeping("bob", order, () => {
            later.push(
              Effect.runPromise(queue("carol", sleeping("carol", order))),
              Effect.runPromise(queue("alice", sleeping("alice 2", order)))
            );
          })
        ),
      ],
      { concurrency: "unbounded" }
    )
  );
  await Promise.all(later);

  expect(order).toEqual(["alice 1", "bob", "carol", "alice 2"]);
});

test("a waiter whose request is cancelled leaves the image queue without costing another user's turn", async () => {
  const queue = fairQueue();
  const order: string[] = [];
  const gate = await run(Deferred.make<null>());
  const started = await run(Deferred.make<null>());

  const holding = Effect.runFork(
    queue(
      "alice",
      Effect.andThen(Deferred.succeed(started, null), Deferred.await(gate))
    )
  );

  await run(Deferred.await(started));

  const cancelled = Effect.runFork(
    queue("bob", sleeping("bob cancelled", order))
  );

  const carol = Effect.runFork(queue("carol", sleeping("carol", order)));
  const dave = Effect.runFork(queue("dave", sleeping("dave", order)));

  await Bun.sleep(5);
  await run(Fiber.interrupt(cancelled));
  await run(Deferred.succeed(gate, null));
  await run(Fiber.join(holding));
  await run(Fiber.join(carol));
  await run(Fiber.join(dave));

  expect(order).toEqual(["carol", "dave"]);

  const next = await run(
    Effect.exit(queue("bob", sleeping("bob again", order)))
  );

  expect(Exit.isSuccess(next)).toBe(true);
  expect(order).toEqual(["carol", "dave", "bob again"]);
});

test("a task interrupted while it holds the image worker hands it on", async () => {
  const queue = fairQueue();
  const order: string[] = [];
  const started = await run(Deferred.make<null>());

  const running = Effect.runFork(
    queue(
      "alice",
      Effect.andThen(Deferred.succeed(started, null), Effect.never)
    )
  );

  await run(Deferred.await(started));

  const waiting = Effect.runFork(queue("bob", sleeping("bob", order)));

  await Bun.sleep(5);
  await run(Fiber.interrupt(running));
  await run(Fiber.join(waiting));

  expect(order).toEqual(["bob"]);
});

test("a keyed slot answers at once when full and is freed on every way out of its scope", async () => {
  const slots = keyedSlots();
  const full = "full" as const;

  const hold = async (key: string, limit: number) =>
    await Effect.runPromise(
      Effect.exit(Effect.scoped(slots.take(key, limit, full)))
    );

  expect(Exit.isSuccess(await hold("alice", 1))).toBe(true);

  const gate = await run(Deferred.make<null>());
  const taken = await run(Deferred.make<null>());

  const first = Effect.runFork(
    Effect.scoped(
      Effect.andThen(
        slots.take("alice", 1, full),
        Effect.andThen(Deferred.succeed(taken, null), Deferred.await(gate))
      )
    )
  );

  await run(Deferred.await(taken));

  const refused = await run(
    Effect.exit(Effect.scoped(slots.take("alice", 1, full)))
  );

  expect(Exit.isFailure(refused) && Cause.squash(refused.cause)).toBe(full);
  expect(Exit.isSuccess(await hold("bob", 1))).toBe(true);

  await run(Fiber.interrupt(first));
  expect(Exit.isSuccess(await hold("alice", 1))).toBe(true);

  const failing = await run(
    Effect.exit(
      Effect.scoped(
        Effect.andThen(slots.take("alice", 1, full), Effect.fail("boom"))
      )
    )
  );

  expect(Exit.isFailure(failing)).toBe(true);
  expect(Exit.isSuccess(await hold("alice", 1))).toBe(true);
});

test("an interrupted image job keeps the image worker until its native encoding settles", async () => {
  const noise = await Bun.file(
    `${import.meta.dir}/../../test/fixtures/noise.png`
  ).bytes();

  const large = await new Bun.Image(noise)
    .resize(4000, 4000, { fit: "fill" })
    .jpeg({ quality: 90 })
    .bytes();

  const log: string[] = [];
  const started = Promise.withResolvers<undefined>();
  const finished = Promise.withResolvers<undefined>();
  // oxlint-disable-next-line typescript/unbound-method -- The wrapper below calls it with its own receiver.
  const encode = Bun.Image.prototype.bytes;
  const bytes = spyOn(Bun.Image.prototype, "bytes");

  bytes.mockImplementation(async function native(this: Bun.Image) {
    log.push("native start");
    started.resolve(undefined);

    const encoded = await encode.call(this);

    log.push("native finish");
    finished.resolve(undefined);

    return encoded;
  });

  try {
    const queue = fairQueue();
    const first = Effect.runFork(queue("first", normalizeImage(large, 2560)));

    await started.promise;

    const next = Effect.runPromise(
      queue(
        "next",
        Effect.sync(() => {
          log.push("next slot granted");
        })
      )
    );

    await run(Fiber.interrupt(first));
    await next;
    await finished.promise;

    expect(log).toEqual(["native start", "native finish", "next slot granted"]);
  } finally {
    bytes.mockRestore();
  }
});

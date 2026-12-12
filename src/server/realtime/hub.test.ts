import { expect, test } from "bun:test";

import { Deferred, Effect, Exit, Fiber } from "effect";
import type { Scope } from "effect";

import type { RealtimeEvent } from "~/contract/realtime";
import { makeHub } from "~/server/realtime/hub";
import type { CheckSubscribers, HubOptions } from "~/server/realtime/hub";

const decoder = new TextDecoder();
const opening = "retry: 3000\n\nevent: ping\ndata:\n\n";

const event = (id: string): RealtimeEvent => ({
  id,
  entity: "issue",
  projectId: null,
});

const allValid: CheckSubscribers = (subscribers) =>
  Effect.succeed(new Set(subscribers.map(({ id }) => id)));

const options = (overrides: Partial<HubOptions> = {}): HubOptions => ({
  check: allValid,
  checkEvery: 6,
  pingInterval: "1 hour",
  queueSize: 256,
  signals: [],
  streamsPerUser: () => 20,
  ...overrides,
});

const alice = { sessionId: "alice-session", userId: "alice" };
const aliceToken = { tokenId: "alice-token", userId: "alice" };
const bob = { sessionId: "bob-session", userId: "bob" };

const text = (chunks: Iterable<Uint8Array>) =>
  [...chunks].map((chunk) => decoder.decode(chunk));

const keepAlive = () => {
  /* another listener, as the server has */
};

const run = async <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  await Effect.runPromise(Effect.scoped(effect));

const collect = (stream: ReadableStream<Uint8Array>, limit = Infinity) =>
  Effect.promise(async () => {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];

    while (chunks.length < limit) {
      // oxlint-disable-next-line no-await-in-loop -- Chunks arrive one after another.
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      chunks.push(value);
    }

    reader.releaseLock();

    return text(chunks);
  });

test("a revoke during a pending credential check wins, and nothing from either side of it is written", async () => {
  const result = await run(
    Effect.gen(function* () {
      const checking = yield* Deferred.make<true>();
      const answer = yield* Deferred.make<true>();

      const hub = yield* makeHub(
        options({
          check: (subscribers) =>
            Deferred.succeed(checking, true).pipe(
              Effect.andThen(Deferred.await(answer)),
              Effect.andThen(allValid(subscribers))
            ),
        })
      );

      const opened = yield* Effect.forkChild(
        Effect.flatMap(hub.subscribe(aliceToken, "acme"), (stream) =>
          collect(stream)
        )
      );

      yield* Deferred.await(checking);
      yield* hub.publish("acme", event("before"));
      yield* hub.closeWhere(
        (subscriber) => subscriber.tokenId === "alice-token"
      );
      yield* hub.publish("acme", event("after"));
      yield* Deferred.succeed(answer, true);

      return {
        left: hub.subscribers().length,
        written: yield* Fiber.join(opened),
      };
    })
  );

  expect(result).toEqual({ left: 0, written: [] });
});

test("a closed stream has left the hub and freed its slot by the time its reader sees the end, so a publish then reaches only open streams", async () => {
  const result = await run(
    Effect.gen(function* () {
      const hub = yield* makeHub(options({ streamsPerUser: () => 1 }));
      const closing = yield* hub.subscribe(alice, "acme");
      const other = yield* hub.subscribe(bob, "acme");
      const reader = closing.getReader();

      yield* Effect.promise(async () => await reader.read());

      const ended = reader.read().then(({ done }) => ({
        done,
        left: hub.subscribers().map(({ userId }) => userId),
        published: Exit.isSuccess(
          Effect.runSyncExit(hub.publish("acme", event("after")))
        ),
        reopened: Exit.isSuccess(
          Effect.runSyncExit(hub.subscribe(alice, "acme"))
        ),
      }));

      yield* hub.closeWhere(({ userId }) => userId === "alice");

      return {
        ended: yield* Effect.promise(async () => await ended),
        other: yield* collect(other, 2),
      };
    })
  );

  expect(result.ended).toEqual({
    done: true,
    left: ["bob"],
    published: true,
    reopened: true,
  });
  expect(result.other).toEqual([
    opening,
    `data: ${JSON.stringify(event("after"))}\n\n`,
  ]);
});

test("closing a session's streams leaves the user's other session and token streams open", async () => {
  const result = await run(
    Effect.gen(function* () {
      const hub = yield* makeHub(options());
      const session = yield* hub.subscribe(alice, "acme");
      const token = yield* hub.subscribe(aliceToken, "acme");
      const sessionFiber = yield* Effect.forkChild(collect(session));

      yield* hub.publish("acme", event("one"));
      yield* hub.closeWhere(
        (subscriber) => subscriber.sessionId === "alice-session"
      );
      yield* hub.publish("acme", event("two"));

      return {
        open: hub.subscribers().map(({ tokenId }) => tokenId),
        session: yield* Fiber.join(sessionFiber),
        token: yield* collect(token, 3),
      };
    })
  );

  expect(result.session).toEqual([
    opening,
    `data: ${JSON.stringify(event("one"))}\n\n`,
  ]);
  expect(result.token).toEqual([
    opening,
    `data: ${JSON.stringify(event("one"))}\n\n`,
    `data: ${JSON.stringify(event("two"))}\n\n`,
  ]);
  expect(result.open).toEqual(["alice-token"]);
});

test("a subscriber that stops reading is dropped without delaying the others", async () => {
  const result = await run(
    Effect.gen(function* () {
      const hub = yield* makeHub(options({ queueSize: 8 }));
      const slow = yield* hub.subscribe(alice, "acme");
      const fast = yield* hub.subscribe(bob, "acme");
      const reading = yield* Effect.forkChild(collect(fast, 21));
      const started = performance.now();

      for (let index = 0; index < 20; index += 1) {
        yield* hub.publish("acme", event(String(index)));
        yield* Effect.yieldNow;
      }

      const elapsed = performance.now() - started;

      return {
        elapsed,
        fast: (yield* Fiber.join(reading)).length,
        open: hub.subscribers().map(({ userId }) => userId),
        slow: (yield* collect(slow)).length,
      };
    })
  );

  expect(result.open).toEqual(["bob"]);
  expect(result.fast).toBe(21);
  expect(result.slow).toBe(9);
  expect(result.elapsed).toBeLessThan(100);
});

test("the batched check closes only stale subscribers of its snapshot, never one registered during its query, and never overlaps", async () => {
  const result = await run(
    Effect.gen(function* () {
      const querying = yield* Deferred.make<true>();
      const answer = yield* Deferred.make<true>();
      let batches = 0;

      const hub = yield* makeHub(
        options({
          check: (subscribers) =>
            subscribers.length === 1
              ? allValid(subscribers)
              : Effect.sync(() => {
                  batches += 1;
                }).pipe(
                  Effect.andThen(Deferred.succeed(querying, true)),
                  Effect.andThen(Deferred.await(answer)),
                  Effect.as(new Set([subscribers[0]?.id ?? 0]))
                ),
        })
      );

      yield* hub.subscribe(alice, "acme");
      yield* hub.subscribe(aliceToken, "acme");

      const sweeping = yield* Effect.forkChild(hub.sweep);

      yield* Deferred.await(querying);
      yield* hub.sweep;
      yield* hub.subscribe(bob, "acme");
      yield* Deferred.succeed(answer, true);
      yield* Fiber.join(sweeping);

      return {
        batches,
        open: hub.subscribers().map(({ userId, tokenId }) => tokenId ?? userId),
      };
    })
  );

  expect(result).toEqual({ batches: 1, open: ["alice", "bob"] });
});

test("past the per-user limit a stream fails at once, and cancelling a body or aborting its request frees the slot", async () => {
  const result = await run(
    Effect.gen(function* () {
      const hub = yield* makeHub(options({ streamsPerUser: () => 1 }));
      const first = yield* hub.subscribe(alice, "acme");
      const refused = yield* Effect.flip(hub.subscribe(alice, "acme"));

      yield* Effect.promise(async () => {
        await first.cancel();
      });

      const controller = new AbortController();

      const second = yield* Effect.exit(
        hub.subscribe(alice, "acme", controller.signal)
      );

      controller.abort();

      const third = yield* Effect.exit(hub.subscribe(alice, "acme"));

      return {
        refused: refused.code,
        second: Exit.isSuccess(second),
        third: Exit.isSuccess(third),
      };
    })
  );

  expect(result).toEqual({
    refused: "rate_limited",
    second: true,
    third: true,
  });
});

test("a shutdown signal ends every stream at once and refuses new ones", async () => {
  const signal = "SIGUSR2";

  process.on(signal, keepAlive);

  try {
    const result = await run(
      Effect.gen(function* () {
        const hub = yield* makeHub(options({ signals: [signal] }));
        const stream = yield* hub.subscribe(alice, "acme");
        const reading = yield* Effect.forkChild(collect(stream));

        process.emit(signal, signal);

        return {
          refused: (yield* Effect.flip(hub.subscribe(bob, "acme"))).code,
          written: yield* Fiber.join(reading),
        };
      })
    );

    expect(result).toEqual({ refused: "shutting_down", written: [opening] });
  } finally {
    process.off(signal, keepAlive);
  }
});

test("pings reach active streams on the shared ticker", async () => {
  const written = await run(
    Effect.gen(function* () {
      const hub = yield* makeHub(options({ pingInterval: "10 millis" }));
      const stream = yield* hub.subscribe(alice, "acme");

      return yield* collect(stream, 3);
    })
  );

  expect(written).toEqual([
    opening,
    "event: ping\ndata:\n\n",
    "event: ping\ndata:\n\n",
  ]);
});

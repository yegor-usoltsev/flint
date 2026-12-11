import { Context, Effect, Exit, FiberSet, Layer, Scope } from "effect";
import type { Duration } from "effect";

import type { Actor } from "~/contract/auth";
import { RateLimited, Unavailable } from "~/contract/errors";
import type { RealtimeEvent } from "~/contract/realtime";
import { Config } from "~/server/config";
import { Db } from "~/server/db/db";
import { keyedSlots } from "~/server/limits";
import { validSubscribers } from "~/server/realtime/credentials";
import type { Subscriber } from "~/server/realtime/credentials";

export type { Subscriber } from "~/server/realtime/credentials";

interface Entry extends Subscriber {
  readonly backlog: Uint8Array[];
  controller: ReadableStreamDefaultController<Uint8Array> | null;
  release: () => void;
  state: "active" | "closed" | "pending";
}

export type CheckSubscribers = (
  subscribers: readonly Subscriber[]
) => Effect.Effect<ReadonlySet<number>>;

export interface HubOptions {
  readonly check: CheckSubscribers;
  readonly checkEvery: number;
  readonly pingInterval: Duration.Input;
  readonly queueSize: number;
  readonly signals: readonly NodeJS.Signals[];
  readonly streamsPerUser: () => number;
}

export interface Hub {
  readonly closeWhere: (
    predicate: (subscriber: Subscriber) => boolean
  ) => Effect.Effect<void>;
  readonly publish: (
    workspaceId: string,
    event: RealtimeEvent
  ) => Effect.Effect<void>;
  readonly publishToUser: (
    userId: string,
    event: RealtimeEvent
  ) => Effect.Effect<void>;
  readonly subscribe: (
    actor: Actor,
    workspaceId: string,
    signal?: AbortSignal
  ) => Effect.Effect<ReadableStream<Uint8Array>, RateLimited | Unavailable>;
  readonly subscribers: () => readonly Subscriber[];
  readonly sweep: Effect.Effect<void>;
}

const encoder = new TextEncoder();
const opening = encoder.encode("retry: 3000\n\nevent: ping\ndata:\n\n");
const ping = encoder.encode("event: ping\ndata:\n\n");

const encode = (event: RealtimeEvent) =>
  encoder.encode(`data: ${JSON.stringify(event)}\n\n`);

const endBody = (controller: ReadableStreamDefaultController<Uint8Array>) => {
  try {
    controller.close();

    return true;
  } catch {
    return false;
  }
};

const ended = () =>
  new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.close();
    },
  });

const add = <K, V>(index: Map<K, Set<V>>, key: K, value: V) => {
  const set = index.get(key) ?? new Set<V>();

  set.add(value);
  index.set(key, set);
};

const remove = <K, V>(index: Map<K, Set<V>>, key: K, value: V) => {
  const set = index.get(key);

  set?.delete(value);

  if (set?.size === 0) {
    index.delete(key);
  }
};

export const makeHub = Effect.fn("makeHub")(function* (options: HubOptions) {
  const fibers = yield* FiberSet.make();
  const fork = yield* FiberSet.runtime(fibers)();
  const entries = new Set<Entry>();
  const byWorkspace = new Map<string, Set<Entry>>();
  const byUser = new Map<string, Set<Entry>>();
  const slots = keyedSlots();
  let nextId = 0;
  let closing = false;
  let ticking = false;
  let sweeping = false;

  const close = (entry: Entry) => {
    if (entry.state === "closed") {
      return;
    }

    entry.state = "closed";
    entries.delete(entry);
    remove(byWorkspace, entry.workspaceId, entry);
    remove(byUser, entry.userId, entry);
    entry.backlog.length = 0;

    if (entry.controller !== null) {
      endBody(entry.controller);
    }

    entry.release();
  };

  const release = (entry: Entry) =>
    Effect.sync(() => {
      close(entry);
    });

  const enqueue = (entry: Entry, chunk: Uint8Array) => {
    const { controller } = entry;

    if (controller === null || (controller.desiredSize ?? 0) <= 0) {
      return false;
    }

    try {
      controller.enqueue(chunk);

      return true;
    } catch {
      return false;
    }
  };

  const deliver = (entry: Entry, chunk: Uint8Array) => {
    if (entry.state === "pending") {
      if (entry.backlog.push(chunk) > options.queueSize) {
        close(entry);
      }
    } else if (entry.state === "active" && !enqueue(entry, chunk)) {
      close(entry);
    }
  };

  const closeAll = () => {
    closing = true;

    for (const entry of entries) {
      close(entry);
    }
  };

  const sweep = Effect.suspend(() => {
    if (sweeping || entries.size === 0) {
      return Effect.void;
    }

    sweeping = true;

    const snapshot = [...entries];

    return options.check(snapshot).pipe(
      Effect.tap((valid) =>
        Effect.sync(() => {
          for (const entry of snapshot) {
            if (!valid.has(entry.id)) {
              close(entry);
            }
          }
        })
      ),
      Effect.catchCause((cause) =>
        Effect.logError("Realtime credential check failed", cause)
      ),
      Effect.ensuring(
        Effect.sync(() => {
          sweeping = false;
        })
      )
    );
  });

  const tick = (count: number) =>
    Effect.sync(() => {
      if (entries.size === 0) {
        ticking = false;

        return false;
      }

      for (const entry of entries) {
        if (entry.state === "active") {
          deliver(entry, ping);
        }
      }

      if (count % options.checkEvery === 0) {
        fork(sweep);
      }

      return true;
    });

  const ticker = (count: number): Effect.Effect<void> =>
    Effect.sleep(options.pingInterval).pipe(
      Effect.andThen(tick(count)),
      Effect.flatMap((more) => (more ? ticker(count + 1) : Effect.void))
    );

  const startTicker = () => {
    if (!ticking) {
      ticking = true;
      fork(ticker(1));
    }
  };

  const register = (
    actor: Actor,
    workspaceId: string,
    scope: Scope.Closeable
  ) =>
    Effect.sync(() => {
      nextId += 1;

      const entry: Entry = {
        backlog: [],
        controller: null,
        id: nextId,
        release: () => {
          Effect.runFork(Scope.close(scope, Exit.void));
        },
        sessionId: actor.sessionId ?? null,
        state: "pending",
        tokenId: actor.tokenId ?? null,
        userId: actor.userId,
        workspaceId,
      };

      entries.add(entry);
      add(byWorkspace, workspaceId, entry);
      add(byUser, actor.userId, entry);
      startTicker();

      return entry;
    });

  const activate = (entry: Entry, signal: AbortSignal | undefined) =>
    new ReadableStream<Uint8Array>(
      {
        cancel: () => {
          close(entry);
        },
        start: (controller) => {
          entry.controller = controller;
          entry.state = "active";
          controller.enqueue(opening);

          for (const chunk of entry.backlog.splice(0)) {
            controller.enqueue(chunk);
          }

          signal?.addEventListener(
            "abort",
            () => {
              close(entry);
            },
            { once: true }
          );

          if (signal?.aborted === true) {
            close(entry);
          }
        },
      },
      new CountQueuingStrategy({ highWaterMark: options.queueSize + 1 })
    );

  const unavailable = new Unavailable({
    code: "shutting_down",
    message: "The server is shutting down; reconnect in a moment",
  });

  const open = (
    actor: Actor,
    workspaceId: string,
    signal: AbortSignal | undefined,
    scope: Scope.Closeable
  ) =>
    Effect.gen(function* () {
      const limit = options.streamsPerUser();

      yield* slots.take(
        actor.userId,
        limit,
        new RateLimited({
          code: "rate_limited",
          message: `Up to ${limit} live-update streams stay open per account; close a tab to free one`,
        })
      );

      const entry = yield* Effect.acquireRelease(
        register(actor, workspaceId, scope),
        release
      );

      const valid = yield* options.check([entry]);

      if (entry.state !== "pending" || !valid.has(entry.id)) {
        close(entry);

        return ended();
      }

      return activate(entry, signal);
    });

  const subscribe = (actor: Actor, workspaceId: string, signal?: AbortSignal) =>
    Effect.gen(function* () {
      if (closing) {
        return yield* unavailable;
      }

      const scope = yield* Scope.make();

      return yield* open(actor, workspaceId, signal, scope).pipe(
        Scope.provide(scope),
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, exit)
        )
      );
    });

  const onSignal = (signal: NodeJS.Signals) => {
    closeAll();

    if (process.listenerCount(signal) === 1) {
      process.off(signal, onSignal);
      process.kill(process.pid, signal);
    }
  };

  for (const signal of options.signals) {
    process.on(signal, onSignal);
  }

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const signal of options.signals) {
        process.off(signal, onSignal);
      }

      closeAll();
    })
  );

  return {
    closeWhere: (predicate) =>
      Effect.sync(() => {
        for (const entry of entries) {
          if (predicate(entry)) {
            close(entry);
          }
        }
      }),
    publish: (workspaceId, event) =>
      Effect.sync(() => {
        const listeners = byWorkspace.get(workspaceId);

        if (listeners !== undefined) {
          const chunk = encode(event);

          for (const entry of listeners) {
            deliver(entry, chunk);
          }
        }
      }),
    publishToUser: (userId, event) =>
      Effect.sync(() => {
        const listeners = byUser.get(userId);

        if (listeners !== undefined) {
          const chunk = encode(event);

          for (const entry of listeners) {
            deliver(entry, chunk);
          }
        }
      }),
    subscribe,
    subscribers: () => [...entries],
    sweep,
  } satisfies Hub;
});

export class Realtime extends Context.Service<Realtime, Hub>()(
  "flint/Realtime"
) {
  static readonly closeMember = (workspaceId: string, userId: string) =>
    Realtime.closeWhere(
      (subscriber) =>
        subscriber.workspaceId === workspaceId && subscriber.userId === userId
    );

  static readonly closeSessions = (sessionIds: readonly string[]) =>
    Realtime.closeWhere(
      (subscriber) =>
        subscriber.sessionId !== null &&
        sessionIds.includes(subscriber.sessionId)
    );

  static readonly closeToken = (tokenId: string) =>
    Realtime.closeWhere((subscriber) => subscriber.tokenId === tokenId);

  static readonly closeWhere = (
    predicate: (subscriber: Subscriber) => boolean
  ) => Effect.flatMap(Realtime, (hub) => hub.closeWhere(predicate));

  static readonly closeWorkspace = (workspaceId: string) =>
    Realtime.closeWhere((subscriber) => subscriber.workspaceId === workspaceId);

  static readonly publish = (workspaceId: string, event: RealtimeEvent) =>
    Effect.flatMap(Realtime, (hub) => hub.publish(workspaceId, event));

  static readonly publishToUser = (userId: string, event: RealtimeEvent) =>
    Effect.flatMap(Realtime, (hub) => hub.publishToUser(userId, event));
}

export const RealtimeLayer = Layer.effect(
  Realtime,
  Effect.gen(function* () {
    const config = yield* Config;
    const db = yield* Db;

    return yield* makeHub({
      check: (subscribers) =>
        validSubscribers(subscribers).pipe(
          Effect.provideService(Db, db),
          Effect.provideService(Config, config),
          Effect.orDie
        ),
      checkEvery: 6,
      pingInterval: "5 seconds",
      queueSize: 256,
      signals: ["SIGINT", "SIGTERM"],
      streamsPerUser: () => config.streamsPerUser,
    });
  })
);

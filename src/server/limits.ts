import { Effect } from "effect";

export const perMinute = (limit: () => number) => {
  const buckets = new Map<string, { at: number; tokens: number }>();

  return (key: string) => {
    const now = Date.now();
    const capacity = limit();

    for (const [stale, bucket] of buckets) {
      if (now - bucket.at < 60_000) {
        break;
      }

      buckets.delete(stale);
    }

    const bucket = buckets.get(key);

    const tokens = Math.min(
      capacity,
      bucket === undefined
        ? capacity
        : bucket.tokens + ((now - bucket.at) / 60_000) * capacity
    );

    buckets.delete(key);

    if (tokens < 1) {
      buckets.set(key, { at: now, tokens });

      return false;
    }

    buckets.set(key, { at: now, tokens: tokens - 1 });

    return true;
  };
};

export const keyedSlots = () => {
  const active = new Map<string, number>();

  const acquire = (key: string, limit: number) => {
    const count = active.get(key) ?? 0;

    if (count >= limit) {
      return false;
    }

    active.set(key, count + 1);

    return true;
  };

  const release = (key: string) => {
    const left = (active.get(key) ?? 1) - 1;

    if (left <= 0) {
      active.delete(key);
    } else {
      active.set(key, left);
    }
  };

  const take = <E>(key: string, limit: number, full: E) =>
    Effect.acquireRelease(
      Effect.suspend(() =>
        acquire(key, limit) ? Effect.void : Effect.fail(full)
      ),
      () =>
        Effect.sync(() => {
          release(key);
        })
    );

  return { acquire, release, take };
};

interface Waiter {
  granted: boolean;
  key: string;
  resume: (() => void) | null;
}

export const fairQueue = () => {
  const queues = new Map<string, Waiter[]>();
  const served = new Map<string, number>();
  let turn = 0;
  let running = false;
  let current: string | null = null;

  const nextKey = () => {
    let pick: string | undefined;

    for (const key of queues.keys()) {
      if (
        pick === undefined ||
        (served.get(key) ?? turn) < (served.get(pick) ?? turn)
      ) {
        pick = key;
      }
    }

    return pick;
  };

  const grant = () => {
    const key = nextKey();
    const queue = key === undefined ? undefined : queues.get(key);
    const waiter = queue?.shift();

    if (queue?.length === 0 && key !== undefined) {
      queues.delete(key);
    }

    if (key === undefined || waiter === undefined) {
      served.clear();
      running = false;
      current = null;

      return;
    }

    turn += 1;
    served.set(key, turn);
    current = key;
    running = true;
    waiter.granted = true;
    waiter.resume?.();
  };

  const enqueue = (waiter: Waiter) => {
    const { key } = waiter;
    const arriving = !queues.has(key) && key !== current;
    const queue = queues.get(key) ?? [];

    queue.push(waiter);
    queues.set(key, queue);
    served.set(key, arriving ? turn - 0.5 : (served.get(key) ?? turn - 0.5));

    if (!running) {
      grant();
    }
  };

  const abandon = (waiter: Waiter) => {
    if (waiter.granted) {
      grant();

      return;
    }

    const queue = queues.get(waiter.key) ?? [];
    const rest = queue.filter((other) => other !== waiter);

    if (rest.length === 0) {
      queues.delete(waiter.key);
    } else {
      queues.set(waiter.key, rest);
    }
  };

  const wait = (waiter: Waiter) =>
    Effect.callback<null>((resume) => {
      waiter.resume = () => {
        resume(Effect.succeed(null));
      };

      enqueue(waiter);
    });

  const holdWorker = <A, E, R>(
    restore: <AX, EX, RX>(
      effect: Effect.Effect<AX, EX, RX>
    ) => Effect.Effect<AX, EX, RX>,
    waiter: Waiter,
    task: Effect.Effect<A, E, R>
  ) =>
    restore(wait(waiter)).pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          abandon(waiter);
        })
      ),
      Effect.andThen(
        restore(task).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              grant();
            })
          )
        )
      )
    );

  return <A, E, R>(key: string, task: Effect.Effect<A, E, R>) =>
    Effect.uninterruptibleMask((restore) =>
      holdWorker(restore, { key, granted: false, resume: null }, task)
    );
};

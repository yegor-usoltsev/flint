import type { Effect } from "effect";

import { appRuntime } from "~/server/runtime";
import type { CoreServices } from "~/server/runtime";

export const testRuntime = appRuntime();

export const runTest = async <A, E>(
  effect: Effect.Effect<A, E, CoreServices>
) => await testRuntime.runPromise(effect);

export const outcome = async (pending: PromiseLike<unknown>) => {
  try {
    await pending;

    return "ran";
  } catch {
    return "rejected";
  }
};

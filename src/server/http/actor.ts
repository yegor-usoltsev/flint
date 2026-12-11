import { Effect } from "effect";

import { CurrentActor } from "~/contract/auth";
import type { Actor } from "~/contract/auth";
import { SqlError } from "~/server/db/db";

const isSqlError = (error: unknown): error is SqlError =>
  error instanceof SqlError;

export const withActor = <A, E, R>(
  run: (actor: Actor) => Effect.Effect<A, E | SqlError, R>
) =>
  Effect.flatMap(CurrentActor, run).pipe(
    Effect.catchIf(isSqlError, Effect.die)
  );

import { Effect } from "effect";
import type { Layer } from "effect";
import type { HttpClient, HttpRouter } from "effect/http";
import type { HttpApiGroup } from "effect/http-api";

import { CurrentActor } from "~/contract/auth";
import type { Actor, Authentication } from "~/contract/auth";
import type { Config } from "~/server/config";
import { SqlError } from "~/server/db/db";
import type { Db } from "~/server/db/db";
import type { Embeddings } from "~/server/integrations/openrouter";
import type { Realtime } from "~/server/realtime/hub";
import type { Presence } from "~/server/realtime/presence";
import type { ObjectDeletions } from "~/server/storage/deletions";
import type { Storage } from "~/server/storage/storage";

const isSqlError = (error: unknown): error is SqlError =>
  error instanceof SqlError;

export const withActor = <A, E, R>(
  run: (actor: Actor) => Effect.Effect<A, E | SqlError, R>
) =>
  Effect.flatMap(CurrentActor, run).pipe(
    Effect.catchIf(isSqlError, Effect.die)
  );

type HandlerServices =
  | Config
  | Db
  | Embeddings
  | HttpClient.HttpClient
  | ObjectDeletions
  | Presence
  | Realtime
  | Storage;

export type GroupLayer<Name extends string> = Layer.Layer<
  HttpApiGroup.Service<"flint", Name>,
  never,
  Authentication | HttpRouter.Request<"Requires", HandlerServices>
>;

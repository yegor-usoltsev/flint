import { Duration, Effect, Layer, ManagedRuntime, References } from "effect";
import { FetchHttpClient } from "effect/http";
import type { HttpClient } from "effect/http";

import { Config } from "~/server/config";
import type { ConfigError } from "~/server/config";
import { DbLayer } from "~/server/db/db";
import type { Db, DbPool } from "~/server/db/db";
import { EmbeddingsLayer } from "~/server/integrations/openrouter";
import type { Embeddings } from "~/server/integrations/openrouter";
import { log, LogLayer } from "~/server/log";
import type { Realtime } from "~/server/realtime/hub";
import type { Presence } from "~/server/realtime/presence";
import { ObjectDeletionsLayer } from "~/server/storage/deletions";
import type { ObjectDeletions } from "~/server/storage/deletions";
import { StorageLayer } from "~/server/storage/storage";
import type { Storage, StorageClient } from "~/server/storage/storage";

export type CoreServices =
  | Config
  | Db
  | DbPool
  | Embeddings
  | HttpClient.HttpClient
  | ObjectDeletions
  | Storage
  | StorageClient;

const SpansOff = Layer.succeed(References.TracerEnabled, false);

export const CoreLayer: Layer.Layer<CoreServices, ConfigError> = Layer.mergeAll(
  ObjectDeletionsLayer,
  EmbeddingsLayer
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(DbLayer, StorageLayer, FetchHttpClient.layer)
  ),
  Layer.provideMerge(Config.layer),
  Layer.provideMerge(LogLayer),
  Layer.provideMerge(SpansOff)
);

export type ServerServices = CoreServices | Presence | Realtime;

export type AppRuntime = ManagedRuntime.ManagedRuntime<
  CoreServices,
  ConfigError
>;

export type ServerRuntime = ManagedRuntime.ManagedRuntime<
  ServerServices,
  ConfigError
>;

export const makeRuntime = (layer: Layer.Layer<CoreServices, ConfigError>) =>
  ManagedRuntime.make(layer);

interface Holder {
  core: AppRuntime | null;
  server: ServerRuntime | null;
  shutdown: Promise<void> | null;
}

declare global {
  var flintRuntime: Holder | undefined;
}

globalThis.flintRuntime ??= { core: null, server: null, shutdown: null };

const holder = globalThis.flintRuntime;

export const appRuntime = (): AppRuntime =>
  (holder.core ??= makeRuntime(CoreLayer));

export const shutdown = async (timeout: Duration.Input = "10 seconds") => {
  const { core, server } = holder;

  holder.shutdown ??= Effect.runPromise(
    Effect.promise(async () => {
      await server?.dispose();
      await core?.dispose();
    }).pipe(
      Effect.timeoutOption(timeout),
      Effect.tap((done) =>
        Effect.sync(() => {
          if (done._tag === "None") {
            log.warn(
              { timeout: Duration.format(Duration.fromInputUnsafe(timeout)) },
              "Shutdown timed out"
            );
          }
        })
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (holder.core === core) {
            holder.core = null;
          }

          if (holder.server === server) {
            holder.server = null;
          }

          holder.shutdown = null;
        })
      ),
      Effect.asVoid
    )
  );

  await holder.shutdown;
};

export const serverRuntime = (
  make: (core: AppRuntime) => ServerRuntime
): ServerRuntime => (holder.server ??= make(appRuntime()));

export const runApp = async <A, E>(
  effect: Effect.Effect<A, E, CoreServices>
) => {
  try {
    return await appRuntime().runPromise(effect);
  } finally {
    await shutdown();
  }
};

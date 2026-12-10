import { Effect, Layer, ManagedRuntime } from "effect";

import { Config } from "~/server/config";
import type { ConfigError } from "~/server/config";
import { DbLayer } from "~/server/db/db";
import type { Db, DbPool } from "~/server/db/db";
import { log, LogLayer } from "~/server/log";
import { StorageLayer } from "~/server/storage/storage";
import type { Storage, StorageClient } from "~/server/storage/storage";

export type CoreServices = Config | Db | DbPool | Storage | StorageClient;

export const CoreLayer: Layer.Layer<CoreServices, ConfigError> = Layer.mergeAll(
  DbLayer,
  StorageLayer
).pipe(Layer.provideMerge(Config.layer), Layer.provideMerge(LogLayer));

const ServerExtras = Layer.empty;

export type AppRuntime = ManagedRuntime.ManagedRuntime<
  CoreServices,
  ConfigError
>;

export type ServerRuntime = ManagedRuntime.ManagedRuntime<
  CoreServices,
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

const shutdownTimeout = "10 seconds";

export const shutdown = async () => {
  holder.shutdown ??= Effect.runPromise(
    Effect.gen(function* () {
      const { core, server } = holder;

      if (server !== null) {
        yield* server.disposeEffect;
      }

      if (core !== null) {
        yield* core.disposeEffect;
      }
    }).pipe(
      Effect.timeoutOption(shutdownTimeout),
      Effect.tap((done) =>
        Effect.sync(() => {
          if (done._tag === "None") {
            log.warn({ timeout: shutdownTimeout }, "Shutdown timed out");
          }
        })
      ),
      Effect.ensuring(
        Effect.sync(() => {
          holder.core = null;
          holder.server = null;
          holder.shutdown = null;
        })
      ),
      Effect.asVoid
    )
  );

  await holder.shutdown;
};

export const startServerRuntime = async (): Promise<ServerRuntime> => {
  const core = appRuntime();

  holder.server ??= ManagedRuntime.make(
    ServerExtras.pipe(
      Layer.provideMerge(Layer.effectContext(core.contextEffect))
    )
  );

  await holder.server.context();

  return holder.server;
};

export const runApp = async <A, E>(
  effect: Effect.Effect<A, E, CoreServices>
) => {
  try {
    return await appRuntime().runPromise(effect);
  } finally {
    await shutdown();
  }
};

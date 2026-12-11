import { Layer, ManagedRuntime } from "effect";

import { RealtimeLayer } from "~/server/realtime/hub";
import { PresenceLayer } from "~/server/realtime/presence";
import { serverRuntime } from "~/server/runtime";
import type { ServerRuntime } from "~/server/runtime";

const ServerLayer = PresenceLayer.pipe(Layer.provideMerge(RealtimeLayer));

export const startServerRuntime = async (): Promise<ServerRuntime> => {
  const runtime = serverRuntime((core) =>
    ManagedRuntime.make(
      ServerLayer.pipe(
        Layer.provideMerge(Layer.effectContext(core.contextEffect))
      )
    )
  );

  await runtime.context();

  return runtime;
};

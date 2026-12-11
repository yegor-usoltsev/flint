import { Layer, ManagedRuntime } from "effect";

import { JobsLayer } from "~/server/jobs";
import { RealtimeLayer } from "~/server/realtime/hub";
import { PresenceLayer } from "~/server/realtime/presence";
import { serverRuntime } from "~/server/runtime";
import type { ServerRuntime } from "~/server/runtime";

const ServerLayer = PresenceLayer.pipe(Layer.provideMerge(RealtimeLayer));

export const startServerRuntime = async (
  options: { readonly jobs?: boolean } = {}
): Promise<ServerRuntime> => {
  const runtime = serverRuntime((core) => {
    const services = ServerLayer.pipe(
      Layer.provideMerge(Layer.effectContext(core.contextEffect))
    );

    return ManagedRuntime.make(
      options.jobs === true
        ? JobsLayer.pipe(Layer.provideMerge(services))
        : services
    );
  });

  await runtime.context();

  return runtime;
};

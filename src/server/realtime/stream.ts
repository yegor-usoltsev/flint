import { Effect } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import type { Actor } from "~/contract/auth";
import { notFound } from "~/contract/errors";
import { requireWorkspace } from "~/server/access";
import { withActor } from "~/server/http/actor";
import type { GroupLayer } from "~/server/http/actor";
import { Realtime } from "~/server/realtime/hub";

export const streamWorkspace = Effect.fn("streamWorkspace")(function* (
  actor: Actor,
  slug: string,
  userId: string | undefined
) {
  if (userId !== undefined && userId !== actor.userId) {
    return yield* notFound("Workspace");
  }

  const workspace = yield* requireWorkspace(actor, slug);
  const hub = yield* Realtime;
  const request = yield* HttpServerRequest.HttpServerRequest;

  const events = yield* hub.subscribe(
    actor,
    workspace.id,
    request.source instanceof Request ? request.source.signal : undefined
  );

  return HttpServerResponse.raw(events, {
    contentType: "text/event-stream",
    headers: { "x-accel-buffering": "no" },
  });
});

export const RealtimeHandlers: GroupLayer<"realtime"> = HttpApiBuilder.group(
  FlintApi,
  "realtime",
  (handlers) =>
    handlers.handle("stream", ({ params, query }) =>
      withActor((actor) => streamWorkspace(actor, params.slug, query.userId))
    )
);

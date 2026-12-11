import { createFileRoute } from "@tanstack/react-router";

import { methodNotAllowed, plainRoute } from "~/server/http/plain";
import { streamWorkspace } from "~/server/realtime.server";

export const Route = createFileRoute("/api/v1/workspaces/$slug/stream")({
  server: {
    handlers: {
      ANY: methodNotAllowed,
      GET: plainRoute<{ slug: string }>(({ actor, params, request }) =>
        streamWorkspace(actor, params.slug, request)
      ),
    },
  },
});

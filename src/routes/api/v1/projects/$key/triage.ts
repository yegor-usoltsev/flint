import { createFileRoute } from "@tanstack/react-router";

import { endpoint, methodNotAllowed } from "~/server/api.server";
import { triage, TriageSchema } from "~/server/jev.server";

export const Route = createFileRoute("/api/v1/projects/$key/triage")({
  server: {
    handlers: {
      ANY: methodNotAllowed,
      POST: endpoint<"POST /projects/:key/triage">(
        async ({ actor, body, params }) =>
          await triage(actor, params.key, await body(TriageSchema))
      ),
    },
  },
});

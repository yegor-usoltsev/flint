import { createFileRoute } from "@tanstack/react-router";

import { methodNotAllowed } from "~/server/http/plain";
import { receiveGiteaWebhook } from "~/server/integrations/gitea-webhook";

export const Route = createFileRoute("/api/webhooks/gitea")({
  server: {
    handlers: {
      ANY: methodNotAllowed,
      POST: receiveGiteaWebhook,
    },
  },
});

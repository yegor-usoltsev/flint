import { createFileRoute } from "@tanstack/react-router";

import { receiveGiteaWebhook } from "~/server/gitea-webhook.server";
import { methodNotAllowed } from "~/server/http/plain";

export const Route = createFileRoute("/api/webhooks/gitea")({
  server: {
    handlers: {
      ANY: methodNotAllowed,
      POST: receiveGiteaWebhook,
    },
  },
});

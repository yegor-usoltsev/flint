import { createFileRoute } from "@tanstack/react-router";

import { finishLogin } from "~/server/auth/oauth";
import { methodNotAllowed } from "~/server/http/plain";

export const Route = createFileRoute("/api/auth/callback")({
  server: { handlers: { ANY: methodNotAllowed, GET: finishLogin } },
});

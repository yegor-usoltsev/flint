import { createFileRoute } from "@tanstack/react-router";

import { methodNotAllowed } from "~/server/http/plain";
import { startLogin } from "~/server/oauth.server";

export const Route = createFileRoute("/api/auth/login")({
  server: { handlers: { ANY: methodNotAllowed, GET: startLogin } },
});

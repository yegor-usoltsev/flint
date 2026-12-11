import { createFileRoute } from "@tanstack/react-router";

import { startLogin } from "~/server/auth/oauth";
import { methodNotAllowed } from "~/server/http/plain";

export const Route = createFileRoute("/api/auth/login")({
  server: { handlers: { ANY: methodNotAllowed, GET: startLogin } },
});

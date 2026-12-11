import { createFileRoute } from "@tanstack/react-router";

import { logout } from "~/server/auth/oauth";
import { methodNotAllowed } from "~/server/http/plain";

export const Route = createFileRoute("/api/auth/logout")({
  server: { handlers: { ANY: methodNotAllowed, POST: logout } },
});

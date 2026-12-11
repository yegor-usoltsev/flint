import { createFileRoute } from "@tanstack/react-router";

import { handleApi } from "~/server/http/handler";

const handle = async ({ request }: { request: Request }) =>
  await handleApi(request);

export const Route = createFileRoute("/api/v1/$")({
  server: {
    handlers: {
      ANY: handle,
    },
  },
});

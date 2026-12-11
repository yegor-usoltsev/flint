import { createFileRoute } from "@tanstack/react-router";

import { downloadFile } from "~/server/files";
import { methodNotAllowed, plainRoute } from "~/server/http/plain";

export const Route = createFileRoute("/files/$fileId")({
  server: {
    handlers: {
      ANY: methodNotAllowed,
      GET: plainRoute<{ fileId: string }>(({ actor, params, request }) =>
        downloadFile(actor, params.fileId, request)
      ),
    },
  },
});

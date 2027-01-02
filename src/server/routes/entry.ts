import { defineHandler } from "nitro";

import { handleServer } from "~/server/http/server";

// Every server endpoint is an entry of the router in src/server/http/server.ts, not a TanStack server route, which
// would miss its logging, error envelope and abort rule and cost about 18% more CPU.
export default defineHandler(async (event) => await handleServer(event.req));

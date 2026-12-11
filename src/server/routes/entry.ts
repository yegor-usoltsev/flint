import { defineHandler } from "nitro";

import { handleServer } from "~/server/http/server";

export default defineHandler(async (event) => await handleServer(event.req));

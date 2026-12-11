import { defineHandler } from "nitro";

import { handleApi } from "~/server/http/handler";

export default defineHandler(async (event) => await handleApi(event.req));

import { DbPool } from "~/server/db/db";

import { runTest } from "./runtime";

export const db = await runTest(DbPool);

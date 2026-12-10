import path from "node:path";

import { migrate } from "~/server/db/migrate";
import { runApp } from "~/server/runtime";

await runApp(migrate(path.join(import.meta.dir, "../migrations")));

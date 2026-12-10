import { DbPool } from "~/server/db/db";
import { appRuntime } from "~/server/runtime";

export const db = appRuntime().runSync(DbPool);

import { runApp } from "~/server/runtime";
import { sweepStorage } from "~/server/storage/sweep";

const { objects, rows } = await runApp(sweepStorage());

console.info(
  `Deleted ${objects} orphaned objects and ${rows} unused logo attachments`
);

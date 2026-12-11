import { runApp } from "~/server/runtime";
import { sweepStorage } from "~/server/storage/sweep";

const { deleted, failed, rows } = await runApp(sweepStorage());

console.info(
  `Removed ${rows} unused logo attachments and deleted ${deleted} queued objects (${failed} failed and stay queued)`
);

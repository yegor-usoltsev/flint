import { Config } from "~/server/config";

import { runTest } from "./runtime";

export const config = await runTest(Config);

const original = structuredClone(config);

export const restoreConfig = () => {
  Object.assign(config, structuredClone(original));
};

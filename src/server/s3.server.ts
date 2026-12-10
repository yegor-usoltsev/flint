import { Effect } from "effect";

import { log } from "~/server/log";
import { appRuntime } from "~/server/runtime";
import { Storage, StorageClient } from "~/server/storage/storage";

export const s3 = appRuntime().runSync(StorageClient);

export const deleteObjects = async (keys: string[]) => {
  const results = await appRuntime().runPromise(
    Effect.flatMap(Storage, (storage) => storage.delete(keys))
  );

  for (const result of results) {
    if (!result.ok) {
      log.error(
        { err: result.error.cause, key: result.key },
        "S3 delete failed"
      );
    }
  }
};

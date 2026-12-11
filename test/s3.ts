import { Effect } from "effect";

import { DbPool, sql } from "~/server/db/db";
import { ObjectDeletions } from "~/server/storage/deletions";
import { Storage, StorageClient } from "~/server/storage/storage";
import { sweepStorage as sweepStorageEffect } from "~/server/storage/sweep";

import { runTest } from "./runtime";

export const s3 = await runTest(StorageClient);

export const deleteObjects = async (keys: readonly string[]) => {
  await runTest(Effect.flatMap(Storage, (storage) => storage.delete(keys)));
};

export const drainDeletions = async (retry = false) =>
  await runTest(
    Effect.flatMap(ObjectDeletions, (deletions) => deletions.drain({ retry }))
  );

export const sweepStorage = async (before?: Date) =>
  await runTest(sweepStorageEffect(before));

export const endUploadGrace = async () => {
  const pool = await runTest(DbPool);

  await pool`
    update object_deletions set not_before = now() - interval '1 second'
    where not doomed
  `;
};

export const intendUploads = async (keys: readonly string[]) => {
  const pool = await runTest(DbPool);

  await pool`
    insert into object_deletions (storage_key, not_before)
    select key, now() + interval '1 hour'
    from unnest(${sql.array([...keys], "text")}) as key
    on conflict (storage_key) do nothing
  `;
};

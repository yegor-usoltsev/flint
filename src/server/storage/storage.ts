import { S3Client } from "bun";
import type { S3ListObjectsOptions } from "bun";
import { Context, Data, Effect, Layer } from "effect";
import type { Duration } from "effect";

import { Config } from "~/server/config";

export class StorageError extends Data.TaggedError("StorageError")<{
  readonly cause: unknown;
  readonly key: string | undefined;
  readonly message: string;
  readonly operation: string;
}> {}

const storageError = (operation: string, key?: string) => (cause: unknown) => {
  const target = key === undefined ? operation : `${operation} of ${key}`;
  const reason = cause instanceof Error ? cause.message : String(cause);

  return new StorageError({
    cause,
    key,
    operation,
    message: `S3 ${target} failed: ${reason}`,
  });
};

export interface StoredObject {
  readonly key: string;
  readonly lastModified: Date | undefined;
  readonly size: number | undefined;
}

export interface ObjectPage {
  readonly objects: readonly StoredObject[];
  readonly truncated: boolean;
}

export type DeleteResult =
  | { readonly key: string; readonly ok: true }
  | { readonly error: StorageError; readonly key: string; readonly ok: false };

type Body = ArrayBuffer | Blob | string | Uint8Array;

export const deleteConcurrency = 8;

export interface Bucket {
  readonly delete: (
    keys: Iterable<string>
  ) => Effect.Effect<readonly DeleteResult[]>;
  readonly exists: (key: string) => Effect.Effect<boolean, StorageError>;
  readonly get: (key: string) => Effect.Effect<Uint8Array, StorageError>;
  readonly list: (
    options: Pick<S3ListObjectsOptions, "maxKeys" | "prefix" | "startAfter">
  ) => Effect.Effect<ObjectPage, StorageError>;
  readonly put: (
    key: string,
    body: Body,
    options?: { readonly type?: string }
  ) => Effect.Effect<void, StorageError>;
  readonly open: (
    key: string,
    range?: { readonly end: number; readonly start: number }
  ) => ReadableStream<Uint8Array>;
}

export class Storage extends Context.Service<Storage, Bucket>()(
  "flint/Storage"
) {}

export class StorageClient extends Context.Service<StorageClient, S3Client>()(
  "flint/StorageClient"
) {}

export const deleteTimeout: Duration.Input = "60 seconds";

export const makeStorage = (
  client: S3Client,
  timeout: Duration.Input = deleteTimeout
): Bucket => ({
  delete: (keys) =>
    Effect.forEach(
      [...new Set(keys)],
      (key) =>
        Effect.tryPromise({
          catch: storageError("delete", key),
          try: async () => {
            await client.delete(key);
          },
        }).pipe(
          Effect.timeoutOrElse({
            duration: timeout,
            orElse: () =>
              Effect.fail(
                storageError(
                  "delete",
                  key
                )(new Error("no answer within the timeout"))
              ),
          }),
          Effect.match({
            onFailure: (error): DeleteResult => ({ error, key, ok: false }),
            onSuccess: (): DeleteResult => ({ key, ok: true }),
          })
        ),
      { concurrency: deleteConcurrency }
    ),
  exists: (key) =>
    Effect.tryPromise({
      catch: storageError("exists", key),
      try: async () => await client.exists(key),
    }),
  get: (key) =>
    Effect.tryPromise({
      catch: storageError("get", key),
      try: async () => await client.file(key).bytes(),
    }),
  list: (options) =>
    Effect.tryPromise({
      catch: storageError("list", options.prefix),
      try: async () => {
        const page = await client.list(options);

        return {
          objects: (page.contents ?? []).map((object) => ({
            key: object.key,
            lastModified:
              object.lastModified === undefined
                ? undefined
                : new Date(object.lastModified),
            size: object.size,
          })),
          truncated: page.isTruncated === true,
        };
      },
    }),
  open: (key, range) => {
    const file = client.file(key);

    return (
      range === undefined ? file : file.slice(range.start, range.end + 1)
    ).stream();
  },
  put: (key, body, options) =>
    Effect.tryPromise({
      catch: storageError("put", key),
      try: async () => {
        await client.write(key, body, { type: options?.type });
      },
    }),
});

export const StorageClientLayer = Layer.effect(
  StorageClient,
  Effect.map(
    Config,
    ({ s3 }) =>
      new S3Client({
        accessKeyId: s3.accessKeyId,
        bucket: s3.bucket,
        endpoint: s3.endpoint,
        region: s3.region,
        secretAccessKey: s3.secretAccessKey,
      })
  )
);

export const StorageLayer = Layer.effect(
  Storage,
  Effect.map(StorageClient, makeStorage)
).pipe(Layer.provideMerge(StorageClientLayer));

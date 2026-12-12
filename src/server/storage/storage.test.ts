import { expect, test } from "bun:test";

import { S3Client } from "bun";
import { Effect } from "effect";

import {
  deleteConcurrency,
  makeStorage,
  Storage,
  StorageError,
} from "~/server/storage/storage";

import { runTest } from "../../../test/runtime";

test("delete reports a result per key and never runs more than 8 deletes at once", async () => {
  let running = 0;
  let peak = 0;
  const deleted: string[] = [];

  class FlakyClient extends S3Client {
    // oxlint-disable-next-line class-methods-use-this -- It overrides S3Client#delete, so it stays an instance method.
    override async delete(key: string) {
      running += 1;
      peak = Math.max(peak, running);
      await Bun.sleep(5);
      running -= 1;

      if (key.endsWith("-bad")) {
        throw new Error(`cannot delete ${key}`);
      }

      deleted.push(key);
    }
  }

  const storage = makeStorage(new FlakyClient({ bucket: "unused" }));

  const keys = Array.from({ length: 40 }, (_, index) =>
    index % 10 === 3 ? `key-${index}-bad` : `key-${index}`
  );

  const results = await Effect.runPromise(
    storage.delete([...keys, keys[0] ?? ""])
  );

  expect(peak).toBe(deleteConcurrency);
  expect(results.map(({ key }) => key)).toEqual(keys);
  expect(deleted.toSorted()).toEqual(
    keys.filter((key) => !key.endsWith("-bad")).toSorted()
  );

  const failures = results.filter((result) => !result.ok);

  expect(failures.map(({ key }) => key)).toEqual([
    "key-3-bad",
    "key-13-bad",
    "key-23-bad",
    "key-33-bad",
  ]);

  for (const failure of failures) {
    expect(failure.ok ? undefined : failure.error).toBeInstanceOf(StorageError);
  }
});

test("a delete that never answers fails its key after the timeout and does not hold the others", async () => {
  class HungClient extends S3Client {
    // oxlint-disable-next-line class-methods-use-this -- It overrides S3Client#delete, so it stays an instance method.
    override async delete(key: string) {
      if (key === "hung") {
        await Promise.withResolvers<undefined>().promise;
      }
    }
  }

  const storage = makeStorage(
    new HungClient({ bucket: "unused" }),
    "50 millis"
  );

  const results = await Effect.runPromise(
    storage.delete(["hung", "fine"]).pipe(Effect.timeout("5 seconds"))
  );

  expect(results.map(({ key, ok }) => [key, ok])).toEqual([
    ["hung", false],
    ["fine", true],
  ]);

  const [hung] = results;

  expect(hung?.ok === false ? hung.error.message : "").toBe(
    "S3 delete of hung failed: no answer within the timeout"
  );
});

test("put, get, open, list, exists and delete work against the bucket", async () => {
  const prefix = `storage-test-${crypto.randomUUID()}/`;
  const key = `${prefix}note.txt`;

  const outcome = await runTest(
    Effect.gen(function* () {
      const storage = yield* Storage;

      yield* storage.put(key, "hello\n", { type: "text/plain" });

      const bytes = yield* storage.get(key);

      const streamed = yield* Effect.promise(
        async () => await new Response(storage.open(key)).text()
      );

      const page = yield* storage.list({ prefix });
      const existed = yield* storage.exists(key);
      const results = yield* storage.delete([key]);
      const exists = yield* storage.exists(key);

      return {
        existed,
        exists,
        results,
        streamed,
        keys: page.objects.map((object) => object.key),
        text: new TextDecoder().decode(bytes),
        truncated: page.truncated,
      };
    })
  );

  expect(outcome).toEqual({
    existed: true,
    exists: false,
    keys: [key],
    results: [{ key, ok: true }],
    streamed: "hello\n",
    text: "hello\n",
    truncated: false,
  });
});

test("a missing object fails get with a StorageError", async () => {
  const error = await runTest(
    Effect.flip(
      Effect.flatMap(Storage, (storage) =>
        storage.get(`storage-test-${crypto.randomUUID()}/missing`)
      )
    )
  );

  expect(error).toBeInstanceOf(StorageError);
  expect(error.operation).toBe("get");
});

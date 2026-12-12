import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";

import { Effect, Layer, ManagedRuntime } from "effect";

import { Db } from "~/server/db/db";
import { log, LogLayer } from "~/server/log";
import { redactText } from "~/server/redact";
import {
  ObjectDeletions,
  ObjectDeletionsLayer,
} from "~/server/storage/deletions";
import { Storage, StorageError } from "~/server/storage/storage";

import { db } from "../../test/db";
import { appRequest, fetchApi, resetDatabase } from "../../test/helpers";
import { runTest } from "../../test/runtime";

const secrets = [
  "hunter2-db-pass",
  "AKIAIOSFODNN7EXAMPLE",
  "0123456789abcdef0123456789abcdef",
  "gtea0123456789abcdefghij",
  "flint_AbCdEfGhIjKlMnOpQrStUvWx",
  "sessionsecretvalue123",
  "plainsessionvalue456",
];

const leaky = [
  "connect to postgres://flint:hunter2-db-pass@db.internal:5432/flint failed",
  "GET https://s3.example/bucket/key?X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261211&X-Amz-Signature=0123456789abcdef0123456789abcdef",
  "sent Authorization: Bearer gtea0123456789abcdefghij",
  "token flint_AbCdEfGhIjKlMnOpQrStUvWx",
  "Cookie: __Host-flint_session=sessionsecretvalue123",
  "Cookie: flint_session=plainsessionvalue456",
].join("; ");

let written: string[] = [];

beforeEach(async () => {
  await resetDatabase();
  written = [];
  spyOn(process.stdout, "write").mockImplementation((chunk) => {
    written.push(String(chunk));

    return true;
  });
});

afterEach(() => {
  mock.restore();
});

const found = (text: string) =>
  secrets.filter((secret) => text.includes(secret));

test("no credential-shaped text survives a log line, whichever field carries it", async () => {
  const cause = new Error(leaky, {
    cause: { headers: { authorization: "Bearer gtea0123456789abcdefghij" } },
  });

  const looped = new Error("looped");

  looped.cause = looped;

  await runTest(
    Effect.logError("Upstream failed", {
      big: 10n,
      err: new Error("request failed", { cause }),
      looped,
      note: leaky,
      token: "flint_AbCdEfGhIjKlMnOpQrStUvWx",
    })
  );
  const shared = { region: "eu" };

  log.error({ level: "debug", password: secrets[0], url: leaky }, leaky);
  log.info({ first: shared, second: shared });

  const lines = written.join("");

  expect(found(lines)).toEqual([]);
  expect(lines).toContain('"big":"10"');
  expect(lines).toContain("[Circular]");
  expect(lines).toContain('"first":{"region":"eu"},"second":{"region":"eu"}');
  expect(written.at(-2)).toStartWith('{"level":"error"');
  expect(found(redactText(leaky))).toEqual([]);
});

test("a webhook whose processing fails with credential-shaped text records and logs none of it", async () => {
  const body = JSON.stringify({
    context: "ci/test",
    id: 1,
    repository: {
      full_name: "acme/app",
      html_url: "http://gitea.test/acme/app",
    },
    sha: "abc",
    state: "success",
    updated_at: leaky,
  });

  const response = await fetchApi(
    appRequest("/api/webhooks/gitea", {
      body,
      headers: {
        "content-type": "application/json",
        "x-gitea-delivery": "leaky-delivery",
        "x-gitea-event": "status",
        "x-gitea-signature": createHmac("sha256", "test-webhook-secret")
          .update(body)
          .digest("hex"),
      },
      method: "POST",
    })
  );

  const [row] = await db<{ error: string }[]>`
    select error from webhook_deliveries where delivery_id = 'leaky-delivery'
  `;

  expect(response.status).toBe(500);
  expect(row?.error).toContain("invalid input syntax");
  expect(found(row?.error ?? "")).toEqual([]);
  expect(found(written.join(""))).toEqual([]);
});

test("a failing S3 delete with credential-shaped text records and logs none of it", async () => {
  const [database, storage] = await runTest(Effect.all([Db, Storage]));
  const key = `leaky/${Bun.randomUUIDv7()}`;

  const runtime = ManagedRuntime.make(
    ObjectDeletionsLayer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Db, database),
          Layer.succeed(Storage, {
            ...storage,
            delete: (keys) =>
              Effect.succeed(
                [...keys].map((failed) => ({
                  error: new StorageError({
                    cause: new Error(leaky),
                    key: failed,
                    message: leaky,
                    operation: "delete",
                  }),
                  key: failed,
                  ok: false as const,
                }))
              ),
          })
        )
      ),
      Layer.provideMerge(LogLayer)
    )
  );

  try {
    await runtime.runPromise(
      Effect.flatMap(ObjectDeletions, (deletions) =>
        Effect.andThen(deletions.enqueue([key]), deletions.drain())
      )
    );

    const [row] = await db<{ lastError: string }[]>`
      select last_error as "lastError" from object_deletions where storage_key = ${key}
    `;

    expect(row?.lastError).toContain("[redacted]");
    expect(written.join("")).toContain("S3 delete failed");
    expect(found(row?.lastError ?? "")).toEqual([]);
    expect(found(written.join(""))).toEqual([]);
  } finally {
    await runtime.dispose();
    await db`delete from object_deletions where storage_key = ${key}`;
  }
});

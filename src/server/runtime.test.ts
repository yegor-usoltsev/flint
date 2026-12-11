import { expect, test } from "bun:test";
import path from "node:path";

import { Effect, Schema } from "effect";

import { Db, DbPool } from "~/server/db/db";
import { CoreLayer, makeRuntime } from "~/server/runtime";

import { db as sharedPool } from "../../test/db";
import { createUser, resetDatabase, stubGiteaUsers } from "../../test/helpers";
import {
  createIssue,
  createProject,
  createWorkspace,
} from "../../test/promises";
import { lockTable, outcome } from "../../test/runtime";
import { deleteObjects, endUploadGrace, s3, sweepStorage } from "../../test/s3";

test("disposing a runtime twice is safe, and no query reaches its pool afterwards", async () => {
  const runtime = makeRuntime(CoreLayer);

  const query = Effect.flatMap(
    Db,
    (db) => db<{ one: number }>`select 1 as one`
  );

  expect(await runtime.runPromise(query)).toEqual([{ one: 1 }]);

  const pool = await runtime.runPromise(DbPool);

  await Promise.all([runtime.dispose(), runtime.dispose()]);
  await runtime.dispose();

  expect(await outcome(runtime.runPromise(query))).toBe("rejected");
  expect(await outcome(pool`select 1`)).toBe("rejected");
});

test("shutdown of the process runtime is idempotent and closes the pool the old modules use", () => {
  const child = Bun.spawnSync(
    [
      "bun",
      path.join(import.meta.dir, "../../test/fixtures/runtime-shutdown.ts"),
    ],
    { env: process.env, stderr: "pipe", stdout: "pipe" }
  );

  expect(child.stderr.toString()).toBe("");
  expect(child.exitCode).toBe(0);
  expect(
    JSON.parse(child.stdout.toString().trim().split("\n").at(-1) ?? "")
  ).toEqual({
    before: [{ one: 1 }],
    pool: "rejected",
    runtime: "rejected",
  });
});

test("a runtime created while shutdown disposes the old ones stays in use and is not dropped", () => {
  const child = Bun.spawnSync(
    [
      "bun",
      path.join(
        import.meta.dir,
        "../../test/fixtures/runtime-shutdown-race.ts"
      ),
    ],
    { env: process.env, stderr: "pipe", stdout: "pipe" }
  );

  expect(child.stderr.toString()).toBe("");
  expect(
    JSON.parse(child.stdout.toString().trim().split("\n").at(-1) ?? "")
  ).toEqual({ kept: true, query: [{ one: 1 }] });
});

test("shutdown returns at its deadline even when a fiber refuses to stop", () => {
  const child = Bun.spawnSync(
    [
      "bun",
      path.join(
        import.meta.dir,
        "../../test/fixtures/runtime-shutdown-deadline.ts"
      ),
    ],
    { env: process.env, stderr: "pipe", stdout: "pipe" }
  );

  expect(child.exitCode).toBe(0);
  expect(
    JSON.parse(child.stdout.toString().trim().split("\n").at(-1) ?? "")
  ).toEqual({ withinDeadline: true });
});

const readRest = async (
  reader: ReadableStreamDefaultReader<Uint8Array>
): Promise<Uint8Array[]> => {
  const chunk = await reader.read();

  return chunk.done ? [] : [chunk.value, ...(await readRest(reader))];
};

const writeDuringShutdown = async (
  deadline: string,
  releaseBeforeExit: boolean
) => {
  await resetDatabase();
  stubGiteaUsers();

  const root = { userId: await createUser("root") };
  const workspace = await createWorkspace(root, { name: "Acme", slug: "acme" });

  await createProject(root, "acme", { color: "blue", key: "ENG", name: "E" });

  const issue = await createIssue(root, "ENG", { title: "Files" });
  const attachments = await lockTable("attachments");

  const child = Bun.spawn(
    [
      "bun",
      path.join(import.meta.dir, "../../test/fixtures/shutdown-midwrite.ts"),
      root.userId,
      issue.key,
      deadline,
    ],
    { env: process.env, stderr: "pipe", stdin: "pipe", stdout: "pipe" }
  );

  const lines = child.stdout.getReader();
  const decoder = new TextDecoder();

  await lines.read();
  await attachments.blocked();
  void child.stdin.write("shutdown\n");
  await child.stdin.flush();
  await Bun.sleep(600);

  if (releaseBeforeExit) {
    await attachments.release();
  }

  await child.exited;

  if (!releaseBeforeExit) {
    await attachments.release();
  }

  const output = decoder.decode(Bun.concatArrayBuffers(await readRest(lines)));

  const reply = output.trim().split("\n").at(-1) ?? "";

  const last = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({ shutdownMs: Schema.Number, upload: Schema.String })
    )
  )(reply);

  const prefix = `${workspace.id}/`;
  const page = await s3.list({ prefix });
  const stored = (page.contents ?? []).map(({ key }) => key);

  const rows = await sharedPool<
    { key: string }[]
  >`select storage_key as key from attachments`;

  return { last, rows: rows.map(({ key }) => key), stored };
};

test("a shutdown that lands between an upload's S3 put and its commit waits for the commit, so the row and its object both exist", async () => {
  const outcomeOfShutdown = await writeDuringShutdown("3 seconds", true);

  try {
    expect(outcomeOfShutdown.last.shutdownMs).toBeGreaterThanOrEqual(400);
    expect(outcomeOfShutdown.rows).toHaveLength(1);
    expect(outcomeOfShutdown.stored).toEqual(outcomeOfShutdown.rows);
  } finally {
    await deleteObjects(outcomeOfShutdown.stored);
  }
}, 30_000);

test("a shutdown that reaches its deadline mid-write rolls the transaction back, and the sweep removes the object left without a row", async () => {
  const outcomeOfShutdown = await writeDuringShutdown("300 millis", false);

  try {
    expect(outcomeOfShutdown.last.shutdownMs).toBeLessThan(2000);
    expect(outcomeOfShutdown.rows).toEqual([]);
    expect(outcomeOfShutdown.stored).toHaveLength(1);

    await endUploadGrace();
    await sweepStorage();

    const remaining = await s3.list({
      prefix: outcomeOfShutdown.stored[0]?.split("/")[0],
    });

    expect(remaining.contents ?? []).toEqual([]);
  } finally {
    await deleteObjects(outcomeOfShutdown.stored);
  }
}, 30_000);

import { beforeEach, expect, spyOn, test } from "bun:test";
import path from "node:path";

import { Effect } from "effect";

import { findOrphans } from "~/server/storage/orphans";

import { db } from "../../../test/db";
import { createUser, resetDatabase } from "../../../test/helpers";
import { createWorkspace, putPage } from "../../../test/promises";
import { runTest } from "../../../test/runtime";
import {
  deleteObjects,
  drainDeletions,
  intendUploads,
  s3,
  sweepStorage,
} from "../../../test/s3";

beforeEach(async () => {
  await resetDatabase();
});

const stored = async (prefix: string) => {
  const page = await s3.list({ prefix });

  return (page.contents ?? []).map(({ key }) => key).toSorted();
};

const setup = async () => {
  const userId = await createUser("root");
  const actor = { userId };

  const workspace = await createWorkspace(actor, {
    name: "Acme",
    slug: "acme",
  });

  const page = await putPage(
    actor,
    { path: "docs", slug: "acme" },
    {
      body: "",
    }
  );

  const prefix = `${workspace.id}/`;

  const attach = async (name: string, pageId: string | null) => {
    const id = Bun.randomUUIDv7();
    const key = `${prefix}${name}`;

    await s3.write(key, name);
    await intendUploads([key]);
    await db`
      insert into attachments (
        id, workspace_id, wiki_page_id, uploader_id, storage_key, filename,
        content_type, size_bytes
      ) values (
        ${id}, ${workspace.id}, ${pageId}, ${userId}, ${key}, ${name},
        'text/plain', ${name.length}
      )
    `;

    return id;
  };

  await attach("page-file", page.id);
  await db`
    update workspaces set logo_attachment_id = ${await attach("logo", null)}
    where id = ${workspace.id}
  `;
  await attach("replaced-logo", null);
  await s3.write(`${prefix}orphan`, "orphan");

  return prefix;
};

const foreign = `${Bun.randomUUIDv7()}/`;

test("the sweep keeps young draft rows and every object", async () => {
  const prefix = await setup();

  try {
    expect(await sweepStorage()).toMatchObject({ deleted: 0, rows: 0 });
    expect(await stored(prefix)).toHaveLength(4);
  } finally {
    await deleteObjects(await stored(prefix));
  }
});

test("the sweep removes unused logo rows and deletes their objects, and never lists the bucket", async () => {
  const prefix = await setup();
  const listing = spyOn(s3, "list");

  try {
    expect(await sweepStorage(new Date(Date.now() + 60_000))).toMatchObject({
      deleted: 1,
      rows: 1,
    });
    expect(listing).not.toHaveBeenCalled();
    expect(await stored(prefix)).toEqual([
      `${prefix}logo`,
      `${prefix}orphan`,
      `${prefix}page-file`,
    ]);
  } finally {
    listing.mockRestore();
    await deleteObjects(await stored(prefix));
  }
});

test("the sweep retries failed deletions and drops tombstones older than a day", async () => {
  const prefix = await setup();
  const retried = `${prefix}retried`;
  const tombstone = `${prefix}gone`;

  try {
    await s3.write(retried, "left over from a failed deletion");
    await db`
      insert into object_deletions (storage_key, doomed, attempts, last_error)
      values (${retried}, true, 2, 'earlier failure')
    `;
    await db`
      insert into object_deletions (storage_key, doomed, deleted_at)
      values (${tombstone}, true, now() - interval '2 days')
    `;

    expect(await sweepStorage()).toMatchObject({ deleted: 1, failed: 0 });
    expect(await s3.exists(retried)).toBe(false);
    expect(
      await db`select storage_key from object_deletions where deleted_at is null`
    ).toHaveLength(0);
    expect(
      await db`select 1 from object_deletions where storage_key = ${tombstone}`
    ).toHaveLength(0);
  } finally {
    await deleteObjects(await stored(prefix));
  }
});

const orphans = async (prefix: string, queue: boolean) =>
  await runTest(findOrphans({ prefix, queue }));

test("the orphan report lists objects that no attachment or queue entry references, under its prefix only, and queues nothing by default", async () => {
  const prefix = await setup();

  await s3.write(`${foreign}orphan`, "another deployment's file");

  try {
    expect(await orphans(prefix, false)).toEqual({
      listed: 4,
      orphans: [`${prefix}orphan`],
    });
    expect(await db`select 1 from object_deletions`).toHaveLength(0);
    expect(await stored(foreign)).toEqual([`${foreign}orphan`]);
  } finally {
    await deleteObjects([
      ...(await stored(prefix)),
      ...(await stored(foreign)),
    ]);
  }
});

test("the orphan report with --delete queues the orphans, and a drain deletes them", async () => {
  const prefix = await setup();

  try {
    expect(await orphans(prefix, true)).toMatchObject({
      orphans: [`${prefix}orphan`],
    });
    await drainDeletions();
    expect(await stored(prefix)).toEqual([
      `${prefix}logo`,
      `${prefix}page-file`,
      `${prefix}replaced-logo`,
    ]);
  } finally {
    await deleteObjects(await stored(prefix));
  }
});

test("an orphan report whose listing fails queues nothing", async () => {
  const prefix = await setup();
  const listing = spyOn(s3, "list").mockRejectedValue(new Error("no listing"));

  try {
    const exit = await runTest(
      Effect.exit(findOrphans({ prefix, queue: true }))
    );

    expect(exit._tag).toBe("Failure");
    expect(await db`select 1 from object_deletions`).toHaveLength(0);
  } finally {
    listing.mockRestore();
    await deleteObjects(await stored(prefix));
  }
});

const orphanScript = async (...args: string[]) => {
  const child = Bun.spawn(
    [
      "bun",
      path.join(import.meta.dir, "../../../scripts/storage-orphans.ts"),
      ...args,
    ],
    { env: process.env, stderr: "pipe", stdout: "pipe" }
  );

  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);

  return { code, output: stdout + stderr };
};

test("a plain orphan run and one with only --delete leave another deployment's objects on a shared bucket alone", async () => {
  const prefix = `other-deployment-${Bun.randomUUIDv7()}/`;
  const theirs = `${prefix}live-file`;

  await s3.write(theirs, "belongs to another database");

  try {
    const report = await orphanScript(`--prefix=${prefix}`);
    const refused = await orphanScript("--delete", `--prefix=${prefix}`);

    await drainDeletions(true);

    expect(report.code).toBe(0);
    expect(report.output).toContain(theirs);
    expect(report.output).toContain("--bucket-belongs-to-this-deployment");
    expect(refused.code).not.toBe(0);
    expect(refused.output).toContain("Refusing to delete");
    expect(
      await db`select 1 from object_deletions where storage_key = ${theirs}`
    ).toHaveLength(0);
    expect(await s3.exists(theirs)).toBe(true);
  } finally {
    await deleteObjects([theirs]);
  }
});

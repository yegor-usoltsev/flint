import { beforeEach, expect, spyOn, test } from "bun:test";

import { db } from "../../../test/db";
import { createUser, resetDatabase } from "../../../test/helpers";
import { createWorkspace, putPage } from "../../../test/promises";
import { deleteObjects, s3, sweepStorage } from "../../../test/s3";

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

test("the sweep keeps young objects and rows", async () => {
  const prefix = await setup();

  try {
    expect(await sweepStorage()).toEqual({ objects: 0, rows: 0 });
    expect(await stored(prefix)).toHaveLength(4);
  } finally {
    await deleteObjects(await stored(prefix));
  }
});

test("the sweep deletes objects without rows and unused logo rows, but only in its own workspaces", async () => {
  const prefix = await setup();

  await s3.write(`${foreign}orphan`, "another deployment's file");

  try {
    const result = await sweepStorage(new Date(Date.now() + 60_000));

    expect(result).toEqual({ objects: 1, rows: 1 });
    expect(await stored(foreign)).toEqual([`${foreign}orphan`]);
    expect(await stored(prefix)).toEqual([
      `${prefix}logo`,
      `${prefix}page-file`,
    ]);

    const rows = await db<{ filename: string }[]>`
      select filename from attachments order by filename
    `;

    expect(rows.map(({ filename }) => filename)).toEqual(["logo", "page-file"]);
  } finally {
    await deleteObjects([
      ...(await stored(prefix)),
      ...(await stored(foreign)),
    ]);
  }
});

test("a failing bucket listing still lets the sweep retry queued deletions, and queues no orphans", async () => {
  const prefix = await setup();
  const retried = `${prefix}retried`;

  await s3.write(retried, "left over from a failed deletion");
  await db`
    insert into object_deletions (storage_key, attempts, last_error)
    values (${retried}, 2, 'earlier failure')
  `;

  const listing = spyOn(s3, "list").mockRejectedValue(new Error("no listing"));

  try {
    let failure = "";

    try {
      await sweepStorage(new Date(Date.now() + 60_000));
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }

    expect(failure).toContain("list");
    expect(await s3.exists(retried)).toBe(false);
    expect(await s3.exists(`${prefix}orphan`)).toBe(true);
    expect(await db`select 1 from object_deletions`).toHaveLength(0);
  } finally {
    listing.mockRestore();
    await deleteObjects(await stored(prefix));
  }
});

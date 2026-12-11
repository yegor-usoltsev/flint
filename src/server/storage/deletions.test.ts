import { beforeEach, expect, test } from "bun:test";

import { Effect } from "effect";

import { ObjectDeletions } from "~/server/storage/deletions";

import { db } from "../../../test/db";
import { createUser, resetDatabase } from "../../../test/helpers";
import {
  createIssue,
  createProject,
  createWorkspace,
  putPage,
  uploadFile,
} from "../../../test/promises";
import { runTest } from "../../../test/runtime";
import { deleteObjects, drainDeletions, s3 } from "../../../test/s3";

beforeEach(async () => {
  await resetDatabase();
});

const queued = async () => {
  const rows = await db<{ key: string }[]>`
    select storage_key as key from object_deletions order by storage_key
  `;

  return rows.map(({ key }) => key);
};

const file = (name: string) =>
  new File([name], `${name}.txt`, { type: "text/plain" });

const setup = async () => {
  const actor = { userId: await createUser("root") };

  const workspace = await createWorkspace(actor, {
    name: "Acme",
    slug: "acme",
  });

  await createProject(actor, "acme", { color: "blue", key: "ENG", name: "E" });

  const issue = await createIssue(actor, "ENG", { title: "Files" });
  const page = await putPage(actor, { path: "docs", slug: "acme" }, {});

  const onIssue = await uploadFile(actor, { issueKey: issue.key }, file("a"));
  const onPage = await uploadFile(actor, { pageId: page.id }, file("b"));

  const keys = await db<{ key: string }[]>`
    select storage_key as key from attachments order by storage_key
  `;

  return {
    issue,
    keys: keys.map(({ key }) => key),
    onIssue,
    onPage,
    page,
    workspace,
  };
};

test("deleting an issue, a wiki page or a workspace queues the objects of their attachments through the cascade", async () => {
  const first = await setup();

  const [issueKey = "", pageKey = ""] = await Promise.all(
    [first.issue.id, first.page.id].map(async (id) => {
      const [row] = await db<{ key: string }[]>`
        select storage_key as key from attachments
        where issue_id = ${id} or wiki_page_id = ${id}
      `;

      return row?.key ?? "";
    })
  );

  try {
    await db`delete from issues where id = ${first.issue.id}`;
    expect(await queued()).toEqual([issueKey]);

    await db`delete from wiki_pages where id = ${first.page.id}`;
    expect(await queued()).toEqual([issueKey, pageKey].toSorted());
  } finally {
    await deleteObjects(first.keys);
  }

  await resetDatabase();

  const second = await setup();

  try {
    await db`delete from workspaces where id = ${second.workspace.id}`;
    expect(await queued()).toEqual(second.keys);
  } finally {
    await deleteObjects(second.keys);
  }
});

test("a rolled-back delete queues nothing", async () => {
  const { keys, workspace } = await setup();

  try {
    await db
      .begin(async (tx) => {
        await tx`delete from workspaces where id = ${workspace.id}`;
        await tx`select 1`;
        throw new Error("roll back");
      })
      .catch(() => null);

    expect(await queued()).toEqual([]);
    expect(await db`select 1 from attachments`).toHaveLength(2);
  } finally {
    await deleteObjects(keys);
  }
});

test("a key queued while its row still exists, as after a lost commit acknowledgement, keeps its object", async () => {
  const { keys, onIssue } = await setup();
  const [key = ""] = keys;

  try {
    await runTest(
      Effect.flatMap(ObjectDeletions, (deletions) => deletions.enqueue([key]))
    );

    expect(await drainDeletions()).toEqual({ deleted: 0, failed: 0, kept: 1 });
    expect(await queued()).toEqual([]);
    expect(await s3.exists(key)).toBe(true);
    expect(
      await db`select 1 from attachments where id = ${onIssue.id}`
    ).toHaveLength(1);
  } finally {
    await deleteObjects(keys);
  }
});

test("draining deletes the queued objects and their queue rows", async () => {
  const { keys, workspace } = await setup();

  try {
    await db`delete from workspaces where id = ${workspace.id}`;

    expect(await drainDeletions()).toMatchObject({ kept: 0 });
    expect(await queued()).toEqual([]);
    expect(
      await Promise.all(keys.map(async (key) => await s3.exists(key)))
    ).toEqual([false, false]);
  } finally {
    await deleteObjects(keys);
  }
});

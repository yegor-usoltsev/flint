import { beforeEach, expect, test } from "bun:test";

import { Effect, Layer, ManagedRuntime } from "effect";

import { Db } from "~/server/db/db";
import {
  ObjectDeletions,
  ObjectDeletionsLayer,
} from "~/server/storage/deletions";
import { Storage, StorageError } from "~/server/storage/storage";
import type { DeleteResult } from "~/server/storage/storage";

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

const outbox = async (
  override: (
    keys: Iterable<string>
  ) => Promise<readonly DeleteResult[]> | readonly DeleteResult[] | null = () =>
    null
) => {
  const [database, storage] = await runTest(Effect.all([Db, Storage]));

  const runtime = ManagedRuntime.make(
    ObjectDeletionsLayer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Db, database),
          Layer.succeed(Storage, {
            ...storage,
            delete: (keys) => {
              const replaced = override(keys);

              return replaced === null
                ? storage.delete(keys)
                : Effect.promise(async () => await replaced);
            },
          })
        )
      )
    )
  );

  return {
    dispose: async () => {
      await runtime.dispose();
    },
    drain: async (retry = false) =>
      await runtime.runPromise(
        Effect.flatMap(ObjectDeletions, (deletions) =>
          deletions.drain({ retry })
        )
      ),
  };
};

const enqueue = async (keys: readonly string[]) => {
  await runTest(
    Effect.flatMap(ObjectDeletions, (deletions) => deletions.enqueue(keys))
  );
};

const lockQueued = async (key: string) => {
  const locked = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();

  const holder = db.begin(async (tx) => {
    await tx`select 1 from object_deletions where storage_key = ${key} for update`;
    locked.resolve(undefined);
    await release.promise;
  });

  await locked.promise;

  return {
    release: async () => {
      release.resolve(undefined);
      await holder;
    },
  };
};

const blockedClaims = async () => {
  const [row] = await db<{ count: number }[]>`
    select count(*)::int as count from pg_stat_activity
    where datname = current_database() and wait_event_type = 'Lock'
  `;

  return row?.count ?? 0;
};

const rejected = async (run: () => Promise<void>) => {
  try {
    await run();

    return false;
  } catch {
    return true;
  }
};

const waitForBlocked = async (blocked: number) => {
  const deadline = Date.now() + 3000;

  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- Polls until the claims wait on the lock.
    if ((await blockedClaims()) >= blocked) {
      return;
    }

    // oxlint-disable-next-line no-await-in-loop -- Polls until the claims wait on the lock.
    await Bun.sleep(10);
  }
};

test("two drains that meet a queued key an attachment references keep its object", async () => {
  const { keys, onIssue } = await setup();
  const [key = ""] = keys;
  const first = await outbox();
  const second = await outbox();

  try {
    await enqueue([key]);

    const lock = await lockQueued(key);
    const drains = Promise.all([first.drain(), second.drain()]);

    await Promise.race([drains, waitForBlocked(2)]);
    await lock.release();
    await drains;
    await first.drain();

    expect(await s3.exists(key)).toBe(true);
    expect(
      await db`select 1 from attachments where id = ${onIssue.id}`
    ).toHaveLength(1);
    expect(await queued()).toEqual([]);
  } finally {
    await first.dispose();
    await second.dispose();
    await deleteObjects(keys);
  }
});

test("two concurrent drains delete an unreferenced queued object once", async () => {
  const { keys, workspace } = await setup();
  const [key = ""] = keys;
  const gate = Promise.withResolvers<undefined>();
  const inside = Promise.withResolvers<undefined>();
  const calls: string[][] = [];

  const slow = await outbox(async (batch) => {
    calls.push([...batch]);
    inside.resolve(undefined);
    await gate.promise;

    return [...batch].map((deleted) => ({ key: deleted, ok: true as const }));
  });

  const other = await outbox((batch) => {
    calls.push([...batch]);

    return null;
  });

  try {
    await db`delete from workspaces where id = ${workspace.id}`;
    expect(await queued()).toEqual(keys);

    const first = slow.drain();

    await inside.promise;

    const second = await other.drain();

    expect(second).toEqual({ deleted: 0, failed: 0, kept: 0 });
    gate.resolve(undefined);
    expect(await first).toMatchObject({ deleted: 2 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.toSorted()).toEqual(keys);
    expect(key).not.toBe("");
  } finally {
    gate.resolve(undefined);
    await slow.dispose();
    await other.dispose();
    await deleteObjects(keys);
  }
});

test("an attachment cannot be inserted under a key that is queued for deletion", async () => {
  const { keys, onIssue, workspace } = await setup();
  const [key = ""] = keys;
  const gate = Promise.withResolvers<undefined>();
  const inside = Promise.withResolvers<undefined>();

  const slow = await outbox(async (batch) => {
    inside.resolve(undefined);
    await gate.promise;

    return [...batch].map((deleted) => ({ key: deleted, ok: true as const }));
  });

  const insert = async () => {
    await db`
      insert into attachments (
        id, workspace_id, uploader_id, storage_key, filename, content_type,
        size_bytes
      ) values (
        ${Bun.randomUUIDv7()}, ${workspace.id},
        (select id from users limit 1), ${key}, 'again', 'text/plain', 4
      )
    `;
  };

  try {
    await db`delete from attachments where id = ${onIssue.id}`;
    expect(await queued()).toEqual([key]);

    expect(await rejected(insert)).toBe(true);

    const draining = slow.drain();

    await inside.promise;
    expect(await rejected(insert)).toBe(true);
    gate.resolve(undefined);
    await draining;

    expect(await queued()).toEqual([]);
    expect(
      await db`select 1 from attachments where storage_key = ${key}`
    ).toHaveLength(0);
  } finally {
    gate.resolve(undefined);
    await slow.dispose();
    await deleteObjects(keys);
  }
});

test("a storage key is unique among attachments", async () => {
  const { keys, onIssue } = await setup();
  const [key = ""] = keys;

  try {
    expect(
      await rejected(async () => {
        await db`
            insert into attachments (
              id, workspace_id, uploader_id, storage_key, filename,
              content_type, size_bytes
            ) select ${Bun.randomUUIDv7()}, workspace_id, uploader_id,
              storage_key, 'copy', 'text/plain', 4
            from attachments where id = ${onIssue.id}
          `;
      })
    ).toBe(true);
    expect(key).not.toBe("");
  } finally {
    await deleteObjects(keys);
  }
});

test("a failing deletion is tried once per drain, even when the queue timestamp has microseconds", async () => {
  const { keys } = await setup();
  const [key = ""] = keys;
  let calls = 0;

  const failing = await outbox((batch) => {
    calls += 1;

    return [...batch].map((failed) => ({
      error: new StorageError({
        cause: new Error("simulated storage refusal"),
        key: failed,
        message: "simulated storage refusal",
        operation: "delete",
      }),
      key: failed,
      ok: false as const,
    }));
  });

  try {
    await db`delete from attachments where storage_key = ${key}`;
    await db`
      update object_deletions set created_at = '2025-01-01 00:00:00.123456+00'
      where storage_key = ${key}
    `;
    expect(await failing.drain(true)).toEqual({
      deleted: 0,
      failed: 1,
      kept: 0,
    });
    expect(calls).toBe(1);

    const [row] = await db<{ attempts: number }[]>`
      select attempts from object_deletions where storage_key = ${key}
    `;

    expect(row?.attempts).toBe(1);
    expect(await s3.exists(key)).toBe(true);
  } finally {
    await failing.dispose();
    await deleteObjects(keys);
  }
});

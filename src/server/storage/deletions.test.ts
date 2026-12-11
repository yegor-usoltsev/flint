import { beforeEach, expect, mock, spyOn, test } from "bun:test";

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
import {
  deleteObjects,
  drainDeletions,
  s3,
  sweepStorage,
} from "../../../test/s3";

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

const holdInsert = async (
  issueId: string,
  workspaceId: string,
  key: string
) => {
  const inserted = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();

  const transaction = db.begin(async (tx) => {
    await tx`
      insert into attachments (
        id, workspace_id, issue_id, uploader_id, storage_key, filename,
        content_type, size_bytes
      ) values (
        ${Bun.randomUUIDv7()}, ${workspaceId}, ${issueId},
        (select id from users limit 1), ${key}, 'late.txt', 'text/plain', 4
      )
    `;
    inserted.resolve(undefined);
    await release.promise;
  });

  await inserted.promise;

  return {
    commit: async () => {
      release.resolve(undefined);
      await transaction;
    },
  };
};

const lateKey = (workspaceId: string) => `${workspaceId}/${Bun.randomUUIDv7()}`;

test("a compensation that queues a key while the row's insert is still uncommitted keeps the object", async () => {
  const { issue, keys, workspace } = await setup();
  const key = lateKey(workspace.id);
  const worker = await outbox();

  try {
    await s3.write(key, "late");

    const insert = await holdInsert(issue.id, workspace.id, key);

    const compensation = (async () => {
      await enqueue([key]);
      await worker.drain();
    })();

    await Promise.race([compensation, waitForBlocked(1)]);
    await insert.commit();
    await compensation;

    expect(await s3.exists(key)).toBe(true);
    expect(
      await db`select 1 from attachments where storage_key = ${key}`
    ).toHaveLength(1);
  } finally {
    await worker.dispose();
    await deleteObjects([...keys, key]);
  }
});

test("a drain that finds a queued key waits for an uncommitted insert under it and then keeps the object", async () => {
  const { issue, keys, workspace } = await setup();
  const key = lateKey(workspace.id);
  const worker = await outbox();

  try {
    await s3.write(key, "late");

    const insert = await holdInsert(issue.id, workspace.id, key);

    await db`insert into object_deletions (storage_key) values (${key})`;

    const draining = worker.drain();

    await Promise.race([draining, waitForBlocked(1)]);
    await insert.commit();
    await draining;

    expect(await s3.exists(key)).toBe(true);
    expect(await queued()).toEqual([]);
  } finally {
    await worker.dispose();
    await deleteObjects([...keys, key]);
  }
});

test("a sweep that finds an object whose row is still uncommitted keeps the object", async () => {
  const { issue, keys, workspace } = await setup();
  const key = lateKey(workspace.id);

  try {
    await s3.write(key, "late");

    const insert = await holdInsert(issue.id, workspace.id, key);
    const sweeping = sweepStorage(new Date(Date.now() + 60_000));

    await Promise.race([sweeping, waitForBlocked(1)]);
    await insert.commit();
    await sweeping;

    expect(await s3.exists(key)).toBe(true);
    expect(
      await db`select 1 from attachments where storage_key = ${key}`
    ).toHaveLength(1);
  } finally {
    await deleteObjects([...keys, key]);
  }
});

const queueFake = async (count: number) => {
  const keys = Array.from(
    { length: count },
    (_, index) => `fake/${String(index).padStart(3, "0")}-${Bun.randomUUIDv7()}`
  );

  await enqueue(keys);

  return keys.toSorted();
};

const succeeded = (batch: Iterable<string>) =>
  [...batch].map((key) => ({ key, ok: true as const }));

test("no database transaction stays open while the batch's S3 deletes run", async () => {
  await queueFake(3);

  const gate = Promise.withResolvers<undefined>();
  const inside = Promise.withResolvers<undefined>();

  const worker = await outbox(async (batch) => {
    inside.resolve(undefined);
    await gate.promise;

    return succeeded(batch);
  });

  try {
    const draining = worker.drain();

    await inside.promise;

    const [row] = await db<{ count: number }[]>`
      select count(*)::int as count from pg_stat_activity
      where datname = current_database() and state like 'idle in transaction%'
    `;

    expect(row?.count).toBe(0);
    gate.resolve(undefined);
    expect(await draining).toEqual({ deleted: 3, failed: 0, kept: 0 });
    expect(await queued()).toEqual([]);
  } finally {
    gate.resolve(undefined);
    await worker.dispose();
  }
});

test("a first batch slower than the idle-in-transaction limit still records its results and lets the next batch run", async () => {
  await queueFake(30);

  let calls = 0;

  const worker = await outbox(async (batch) => {
    calls += 1;

    if (calls === 1) {
      await Bun.sleep(10_500);
    }

    return succeeded(batch);
  });

  try {
    expect(await worker.drain()).toEqual({ deleted: 30, failed: 0, kept: 0 });
    expect(calls).toBe(2);
    expect(await queued()).toEqual([]);
  } finally {
    await worker.dispose();
  }
}, 30_000);

test("a key leased by a drain that crashed is skipped until its lease expires, then another drain finishes it", async () => {
  const [key = ""] = await queueFake(1);
  const deleted: string[] = [];

  const worker = await outbox((batch) => {
    deleted.push(...batch);

    return succeeded(batch);
  });

  try {
    await db`
      update object_deletions set claimed_until = now() + interval '1 hour'
      where storage_key = ${key}
    `;
    expect(await worker.drain()).toEqual({ deleted: 0, failed: 0, kept: 0 });
    expect(deleted).toEqual([]);

    await db`
      update object_deletions set claimed_until = now() - interval '1 second'
      where storage_key = ${key}
    `;
    expect(await worker.drain()).toEqual({ deleted: 1, failed: 0, kept: 0 });
    expect(deleted).toEqual([key]);
    expect(await queued()).toEqual([]);
  } finally {
    await worker.dispose();
  }
});

const holdKeyLock = async (key: string) => {
  const locked = Promise.withResolvers<undefined>();
  const proceed = Promise.withResolvers<undefined>();

  const transaction = db.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    locked.resolve(undefined);
    await proceed.promise;
    await tx`
      insert into object_deletions (storage_key) values (${key})
      on conflict (storage_key) do nothing
    `;
  });

  await locked.promise;

  return {
    finish: async () => {
      proceed.resolve(undefined);
      await transaction;
    },
  };
};

test("an enqueue that holds a key's lock while a drain waits for it does not deadlock with the drain", async () => {
  const [key = ""] = await queueFake(1);
  const worker = await outbox((batch) => succeeded(batch));

  try {
    const holder = await holdKeyLock(key);
    const draining = worker.drain(true);

    await Promise.race([draining, waitForBlocked(1)]);

    const finishing = holder.finish();
    const [enqueued, drained] = await Promise.allSettled([finishing, draining]);

    expect(enqueued).toMatchObject({ status: "fulfilled" });
    expect(drained).toMatchObject({ status: "fulfilled" });
    expect(await queued()).toEqual([]);
  } finally {
    await worker.dispose();
  }
}, 15_000);

test("drains, repeated enqueues of the same key, row deletes and inserts under it never deadlock", async () => {
  const { issue, keys, workspace } = await setup();
  const worker = await outbox((batch) => succeeded(batch));
  const other = await outbox((batch) => succeeded(batch));
  const failures: string[] = [];

  const note = async (run: () => Promise<number | object | undefined>) => {
    try {
      await run();
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  };

  try {
    for (let round = 0; round < 40; round += 1) {
      const key = lateKey(workspace.id);

      // oxlint-disable-next-line no-await-in-loop -- Each round starts from a queued key.
      await enqueue([key]);

      // oxlint-disable-next-line no-await-in-loop -- Each round races its own operations.
      await Promise.all([
        note(async () => await worker.drain(true)),
        note(async () => await other.drain(true)),
        note(async () => {
          await enqueue([key]);
        }),
        note(async () => {
          await enqueue([key, `${key}-b`]);
        }),
        note(async () => {
          await db`
            insert into attachments (
              id, workspace_id, issue_id, uploader_id, storage_key, filename,
              content_type, size_bytes
            ) values (
              ${Bun.randomUUIDv7()}, ${workspace.id}, ${issue.id},
              (select id from users limit 1), ${key}, 'x.txt', 'text/plain', 1
            )
          `;
        }),
      ]);

      // oxlint-disable-next-line no-await-in-loop -- Clears what the round left behind.
      await db`delete from attachments where storage_key = ${key}`;
    }

    await worker.drain(true);

    expect(
      failures.filter((message) => !message.includes("is queued"))
    ).toEqual([]);
  } finally {
    await Promise.all([worker.dispose(), other.dispose()]);
    await deleteObjects(keys);
  }
}, 60_000);

test("a drain and the delete of an attachment row whose key is queued never deadlock", async () => {
  const { keys } = await setup();
  const [first = "", second = ""] = keys;
  const worker = await outbox((batch) => succeeded(batch));

  try {
    await enqueue([first, second]);

    await Promise.all([
      worker.drain(true),
      db`delete from attachments where storage_key = ${first}`,
      db`delete from attachments where storage_key = ${second}`,
    ]);
    await worker.drain(true);

    expect(await queued()).toEqual([]);
  } finally {
    await worker.dispose();
    await deleteObjects(keys);
  }
}, 15_000);

const pendingFor = async (workspaceId: string, daysOld: number) => {
  await db`
    insert into pending_prefixes (workspace_id, created_at)
    values (${workspaceId}, now() - make_interval(days => ${daysOld}))
  `;
};

const markers = async () => {
  const rows = await db<{ id: string }[]>`
    select workspace_id as id from pending_prefixes order by 1
  `;

  return rows.map(({ id }) => id);
};

test("a pending prefix stays registered while the sweep skips one of its objects as too young, and goes once it is listed in full", async () => {
  const workspaceId = Bun.randomUUIDv7();
  const key = `${workspaceId}/${Bun.randomUUIDv7()}`;

  try {
    await pendingFor(workspaceId, 3);
    await s3.write(key, "young");

    await sweepStorage(new Date(Date.now() - 2 * 24 * 60 * 60 * 1000));
    await drainDeletions();

    expect(await markers()).toEqual([workspaceId]);
    expect(await queued()).toEqual([]);
    expect(await s3.exists(key)).toBe(true);

    await sweepStorage(new Date(Date.now() + 60_000));
    await drainDeletions();

    expect(await markers()).toEqual([]);
    expect(await s3.exists(key)).toBe(false);
  } finally {
    await deleteObjects([key]);
  }
});

test("a pending prefix with nothing deferred is dropped once it is old, a young one stays, and a workspace that now exists needs none", async () => {
  const { workspace } = await setup();
  const emptyOld = Bun.randomUUIDv7();
  const emptyYoung = Bun.randomUUIDv7();

  await pendingFor(emptyOld, 3);
  await pendingFor(emptyYoung, 0);
  await pendingFor(workspace.id, 0);

  await sweepStorage();

  expect(await markers()).toEqual([emptyYoung]);
});

test("a sweep that cannot list the bucket keeps every pending prefix", async () => {
  const workspaceId = Bun.randomUUIDv7();

  await pendingFor(workspaceId, 3);
  spyOn(s3, "list").mockRejectedValue(new Error("bucket unreachable"));

  try {
    expect(
      await rejected(async () => {
        await sweepStorage();
      })
    ).toBe(true);
  } finally {
    mock.restore();
  }

  expect(await markers()).toEqual([workspaceId]);
});

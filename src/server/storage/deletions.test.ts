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
import {
  deleteObjects,
  drainDeletions,
  endUploadGrace,
  s3,
} from "../../../test/s3";

beforeEach(async () => {
  await resetDatabase();
});

const queued = async () => {
  const rows = await db<{ key: string }[]>`
    select storage_key as key from object_deletions
    where deleted_at is null order by storage_key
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

const rejected = async (run: () => Promise<void>) => {
  try {
    await run();

    return false;
  } catch {
    return true;
  }
};

const intend = async (key: string) => {
  await runTest(
    Effect.flatMap(ObjectDeletions, (deletions) => deletions.intend(key))
  );
};

const lateKey = (workspaceId: string) => `${workspaceId}/${Bun.randomUUIDv7()}`;

const insertRow = async (
  tx: Bun.SQL,
  issueId: string,
  workspaceId: string,
  key: string
) => {
  await tx`
  insert into attachments (
    id, workspace_id, issue_id, uploader_id, storage_key, filename,
    content_type, size_bytes
  ) values (
    ${Bun.randomUUIDv7()}, ${workspaceId}, ${issueId},
    (select id from users limit 1), ${key}, 'late.txt', 'text/plain', 4
  )
  `;
};

const holdInsert = async (
  issueId: string,
  workspaceId: string,
  key: string,
  claimNow = false
) => {
  const inserted = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();

  const transaction = db.begin(async (tx) => {
    if (claimNow) {
      await tx`set constraints attachments_claim_storage_key immediate`;
    }

    await insertRow(tx, issueId, workspaceId, key);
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

const noteFailure = (failures: string[]) => (error: Error) => {
  failures.push(error.message);
};

const succeeded = (batch: Iterable<string>) =>
  [...batch].map((key) => ({ key, ok: true as const }));

const refused = (batch: Iterable<string>) =>
  [...batch].map((key) => ({
    error: new StorageError({
      cause: new Error("simulated storage refusal"),
      key,
      message: "simulated storage refusal",
      operation: "delete",
    }),
    key,
    ok: false as const,
  }));

test("a queued key whose row is deleted in a transaction still open during a drain stays queued, and the next drain deletes its object", async () => {
  const { keys, onIssue } = await setup();
  const [key = ""] = keys;
  const deleted = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();

  try {
    await enqueue([key]);

    const transaction = db.begin(async (tx) => {
      await tx`delete from attachments where id = ${onIssue.id}`;
      deleted.resolve(undefined);
      await release.promise;
    });

    await deleted.promise;
    expect(await drainDeletions()).toEqual({ deleted: 0, failed: 0, kept: 0 });
    release.resolve(undefined);
    await transaction;

    expect(await queued()).toEqual([key]);
    expect(await drainDeletions()).toEqual({ deleted: 1, failed: 0, kept: 0 });
    expect(await s3.exists(key)).toBe(false);
  } finally {
    release.resolve(undefined);
    await deleteObjects(keys);
  }
});

test("two drains in two processes that meet a queued key an attachment references keep its object", async () => {
  const { keys, onIssue } = await setup();
  const [key = ""] = keys;
  const first = await outbox();
  const second = await outbox();

  try {
    await enqueue([key]);

    const lock = await lockQueued(key);

    expect(await Promise.all([first.drain(), second.drain()])).toEqual([
      { deleted: 0, failed: 0, kept: 0 },
      { deleted: 0, failed: 0, kept: 0 },
    ]);
    await lock.release();
    await Promise.all([first.drain(), second.drain()]);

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

test("an insert whose key a drain dooms before the insert commits fails at commit, so no committed row ever lacks its object", async () => {
  const { issue, keys, workspace } = await setup();
  const key = lateKey(workspace.id);

  try {
    await s3.write(key, "late");

    const insert = await holdInsert(issue.id, workspace.id, key);

    await enqueue([key]);
    expect(await drainDeletions()).toEqual({ deleted: 1, failed: 0, kept: 0 });
    expect(await rejected(insert.commit)).toBe(true);

    expect(
      await db`select 1 from attachments where storage_key = ${key}`
    ).toHaveLength(0);
    expect(await s3.exists(key)).toBe(false);
  } finally {
    await deleteObjects([...keys, key]);
  }
});

test("a key queued while its row's insert is uncommitted stays with its object once the insert commits first", async () => {
  const { issue, keys, workspace } = await setup();
  const key = lateKey(workspace.id);

  try {
    await s3.write(key, "late");

    const insert = await holdInsert(issue.id, workspace.id, key);

    await enqueue([key]);
    await insert.commit();

    expect(await drainDeletions()).toEqual({ deleted: 0, failed: 0, kept: 0 });
    expect(await queued()).toEqual([]);
    expect(await s3.exists(key)).toBe(true);
  } finally {
    await deleteObjects([...keys, key]);
  }
});

test("a drain skips a key that an insert has claimed but not yet committed, and the object stays", async () => {
  const { issue, keys, workspace } = await setup();
  const key = lateKey(workspace.id);
  const worker = await outbox();

  try {
    await s3.write(key, "late");
    await enqueue([key]);

    const insert = await holdInsert(issue.id, workspace.id, key, true);

    expect(await worker.drain()).toEqual({ deleted: 0, failed: 0, kept: 0 });
    await insert.commit();
    await worker.drain();

    expect(await s3.exists(key)).toBe(true);
    expect(await queued()).toEqual([]);
  } finally {
    await worker.dispose();
    await deleteObjects([...keys, key]);
  }
});

test("an upload in progress keeps its object while its intent is within the grace period, and its commit clears the intent", async () => {
  const { issue, keys, workspace } = await setup();
  const key = lateKey(workspace.id);

  try {
    await intend(key);
    await s3.write(key, "uploading");

    expect(await drainDeletions(true)).toEqual({
      deleted: 0,
      failed: 0,
      kept: 0,
    });
    expect(await s3.exists(key)).toBe(true);

    await insertRow(db, issue.id, workspace.id, key);

    expect(await queued()).toEqual([]);
  } finally {
    await deleteObjects([...keys, key]);
  }
});

test("an upload that dies after its S3 put leaves an intent that a drain after the grace period deletes", async () => {
  const workspaceId = Bun.randomUUIDv7();
  const key = lateKey(workspaceId);

  try {
    await intend(key);
    await s3.write(key, "left behind");
    await endUploadGrace();

    expect(await drainDeletions()).toEqual({ deleted: 1, failed: 0, kept: 0 });
    expect(await s3.exists(key)).toBe(false);
    expect(await queued()).toEqual([]);
  } finally {
    await deleteObjects([key]);
  }
});

test("keys a drain doomed before its process died are deleted by the next drain", async () => {
  const key = `fake/${Bun.randomUUIDv7()}`;
  const deleted: string[] = [];

  const worker = await outbox((batch) => {
    deleted.push(...batch);

    return succeeded(batch);
  });

  try {
    await db`insert into object_deletions (storage_key, doomed) values (${key}, true)`;

    expect(await worker.drain()).toEqual({ deleted: 1, failed: 0, kept: 0 });
    expect(deleted).toEqual([key]);
    expect(await queued()).toEqual([]);
  } finally {
    await worker.dispose();
  }
});

test("an upload stalled past its grace period, whose object a drain deleted and whose tombstone expired, cannot commit its row", async () => {
  const { issue, keys, workspace } = await setup();
  const key = lateKey(workspace.id);

  try {
    await intend(key);
    await s3.write(key, "stalled");
    await endUploadGrace();
    expect(await drainDeletions()).toMatchObject({ deleted: 1 });
    await db`delete from object_deletions where deleted_at is not null`;

    expect(
      await rejected(async () => {
        await insertRow(db, issue.id, workspace.id, key);
      })
    ).toBe(true);
    expect(
      await db`select 1 from attachments where storage_key = ${key}`
    ).toHaveLength(0);
  } finally {
    await deleteObjects([...keys, key]);
  }
});

test("an attachment row needs an upload intent for its key", async () => {
  const { issue, keys, workspace } = await setup();
  const key = lateKey(workspace.id);

  try {
    expect(
      await rejected(async () => {
        await insertRow(db, issue.id, workspace.id, key);
      })
    ).toBe(true);
  } finally {
    await deleteObjects(keys);
  }
});

test("an attachment cannot be inserted under a key that a drain has doomed", async () => {
  const { keys, onIssue, workspace } = await setup();
  const [key = ""] = keys;
  const gate = Promise.withResolvers<undefined>();
  const inside = Promise.withResolvers<undefined>();

  const slow = await outbox(async (batch) => {
    inside.resolve(undefined);
    await gate.promise;

    return succeeded(batch);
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

test("an insert under a queued key that no drain has doomed takes the key back out of the queue", async () => {
  const { issue, keys, onIssue, workspace } = await setup();
  const [key = ""] = keys;

  try {
    await db`delete from attachments where id = ${onIssue.id}`;
    expect(await queued()).toEqual([key]);

    await insertRow(db, issue.id, workspace.id, key);

    expect(await queued()).toEqual([]);
    expect(await drainDeletions()).toEqual({ deleted: 0, failed: 0, kept: 0 });
    expect(await s3.exists(key)).toBe(true);
  } finally {
    await deleteObjects(keys);
  }
});

test("an attachment inserted and deleted in one transaction leaves its key queued", async () => {
  const { issue, keys, workspace } = await setup();
  const key = lateKey(workspace.id);

  try {
    await s3.write(key, "short-lived");
    await intend(key);
    await db.begin(async (tx) => {
      await insertRow(tx, issue.id, workspace.id, key);
      await tx`delete from attachments where storage_key = ${key}`;
    });

    expect(await queued()).toContain(key);
    expect(await drainDeletions()).toMatchObject({ deleted: 1 });
    expect(await s3.exists(key)).toBe(false);
  } finally {
    await deleteObjects([...keys, key]);
  }
});

test("a storage key is unique among attachments", async () => {
  const { keys, onIssue } = await setup();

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
  } finally {
    await deleteObjects(keys);
  }
});

test("two drains in two processes delete a doomed object and leave the queue empty, whichever gets there first", async () => {
  const { keys, workspace } = await setup();
  const gate = Promise.withResolvers<undefined>();
  const inside = Promise.withResolvers<undefined>();

  const slow = await outbox(async (batch) => {
    inside.resolve(undefined);
    await gate.promise;

    return succeeded(batch);
  });

  const other = await outbox();

  try {
    await db`delete from workspaces where id = ${workspace.id}`;

    const first = slow.drain();

    await inside.promise;
    expect(await other.drain()).toMatchObject({ deleted: 2, failed: 0 });
    gate.resolve(undefined);
    await first;

    expect(await queued()).toEqual([]);
    expect(
      await Promise.all(keys.map(async (key) => await s3.exists(key)))
    ).toEqual([false, false]);
  } finally {
    gate.resolve(undefined);
    await slow.dispose();
    await other.dispose();
    await deleteObjects(keys);
  }
});

test("a failing deletion is tried once per drain, only the retrying drain tries it again, and it records the attempt", async () => {
  const key = `fake/${Bun.randomUUIDv7()}`;
  let calls = 0;

  const failing = await outbox((batch) => {
    calls += 1;

    return refused(batch);
  });

  try {
    await enqueue([key]);
    expect(await failing.drain()).toEqual({ deleted: 0, failed: 1, kept: 0 });
    expect(await failing.drain()).toEqual({ deleted: 0, failed: 0, kept: 0 });
    expect(await failing.drain(true)).toEqual({
      deleted: 0,
      failed: 1,
      kept: 0,
    });
    expect(calls).toBe(2);

    const [row] = await db<{ attempts: number }[]>`
      select attempts from object_deletions where storage_key = ${key}
    `;

    expect(row?.attempts).toBe(2);
  } finally {
    await failing.dispose();
    await db`delete from object_deletions where storage_key = ${key}`;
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
          await insertRow(db, issue.id, workspace.id, key);
        }),
      ]);

      // oxlint-disable-next-line no-await-in-loop -- Clears what the round left behind.
      await db`delete from attachments where storage_key = ${key}`;
    }

    await worker.drain(true);

    expect(
      failures.filter(
        (message) => !message.includes("has no live upload intent")
      )
    ).toEqual([]);
  } finally {
    await Promise.all([worker.dispose(), other.dispose()]);
    await deleteObjects(keys);
  }
}, 60_000);

test("a drain and the delete of attachment rows whose keys are queued never deadlock", async () => {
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

test("a commit that claims several keys while drains doom them in another order never deadlocks", async () => {
  const { issue, keys, workspace } = await setup();
  const worker = await outbox((batch) => succeeded(batch));
  const failures: string[] = [];

  try {
    for (let round = 0; round < 20; round += 1) {
      const batch = Array.from({ length: 4 }, () => lateKey(workspace.id));

      // oxlint-disable-next-line no-await-in-loop -- Each round queues its own keys.
      await enqueue(batch);

      // oxlint-disable-next-line no-await-in-loop -- Each round races one commit against drains.
      await Promise.all([
        db
          .begin(async (tx) => {
            for (const key of batch.toReversed()) {
              // oxlint-disable-next-line no-await-in-loop -- Rows go in one by one, like a seed.
              await insertRow(tx, issue.id, workspace.id, key);
            }
          })
          .catch(noteFailure(failures)),
        worker.drain(),
        worker.drain(),
      ]);
    }

    expect(
      failures.filter(
        (message) => !message.includes("has no live upload intent")
      )
    ).toEqual([]);
  } finally {
    await worker.dispose();
    await deleteObjects(keys);
  }
}, 60_000);

test("a delete that times out and lands later can only hit a doomed key, which no attachment can take again", async () => {
  const { issue, keys, workspace } = await setup();
  const key = lateKey(workspace.id);
  const landsLater: string[] = [];

  const timingOut = await outbox((batch) => {
    landsLater.push(...batch);

    return refused(batch);
  });

  try {
    await s3.write(key, "doomed");
    await enqueue([key]);
    expect(await timingOut.drain()).toMatchObject({ failed: 1 });

    await deleteObjects(landsLater);

    expect(
      await rejected(async () => {
        await insertRow(db, issue.id, workspace.id, key);
      })
    ).toBe(true);
    expect(
      await db`select 1 from attachments where storage_key = ${key}`
    ).toHaveLength(0);
  } finally {
    await timingOut.dispose();
    await deleteObjects([...keys, key]);
  }
});

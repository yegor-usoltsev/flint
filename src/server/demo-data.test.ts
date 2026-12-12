import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";

import { Effect, Layer } from "effect";

import { Db, DbFromPool, DbPool, makePool } from "~/server/db/db";
import { insertDemoProject } from "~/server/demo-data";
// oxlint-disable-next-line sonarjs/no-wildcard-import -- Spying on createIssue needs the module namespace.
import * as issuesWrite from "~/server/issues/write";
import { ObjectDeletionsLayer } from "~/server/storage/deletions";
import { createWorkspace } from "~/server/workspaces";

import { db } from "../../test/db";
import {
  appRequest,
  createUser,
  fetchApi,
  resetDatabase,
  sendApi,
  sessionCookieFor,
} from "../../test/helpers";
import { lockTable, runTest } from "../../test/runtime";
import { deleteObjects, drainDeletions, s3, sweepStorage } from "../../test/s3";

beforeEach(async () => {
  await resetDatabase();
});

afterEach(() => {
  mock.restore();
});

const create = async (
  cookie: string,
  slug: string,
  name: string,
  demo: boolean | null = true
) =>
  await sendApi(cookie, "POST", "/api/v1/workspaces", {
    body: { demo: demo ?? undefined, name, slug },
  });

const contentOf = async (slug: string) => {
  const projects = await db<{ key: string; name: string }[]>`
    select p.key, p.name from projects p
    join workspaces w on w.id = p.workspace_id
    where w.slug = ${slug}
    order by p.key
  `;

  const issues = await db<{ assignee: string; key: string; title: string }[]>`
    select p.key || '-' || i.number as key, i.title, u.username as assignee
    from issues i
    join projects p on p.id = i.project_id
    join workspaces w on w.id = p.workspace_id
    join users u on u.id = i.assignee_id
    where w.slug = ${slug}
    order by i.number
  `;

  const pages = await db<{ body: string; path: string; title: string }[]>`
    select wp.path, wp.title, wp.body_md as body from wiki_pages wp
    join workspaces w on w.id = wp.workspace_id
    where w.slug = ${slug}
  `;

  const [files] = await db<{ count: number }[]>`
    select count(*)::int as count from attachments a
    join workspaces w on w.id = a.workspace_id
    where w.slug = ${slug}
  `;

  return {
    files: files?.count,
    issues: [...issues],
    pages: [...pages],
    projects: [...projects],
  };
};

test("demo data adds a Getting started project with steps and a guide with screenshots", async () => {
  const alice = await sessionCookieFor(await createUser("alice"));

  expect(await create(alice, "acme", "Acme Corp")).toMatchObject({
    status: 201,
  });

  const { files, issues, pages, projects } = await contentOf("acme");

  expect(projects).toEqual([{ key: "AC", name: "Getting started" }]);
  expect(issues.map(({ key }) => key)).toEqual([
    "AC-1",
    "AC-2",
    "AC-3",
    "AC-4",
    "AC-5",
  ]);
  expect(issues.every(({ assignee }) => assignee === "alice")).toBe(true);

  const recent = await db<{ number: number }[]>`
    select number from issues order by updated_at desc
  `;

  expect(recent.map(({ number }) => number)).toEqual([1, 2, 3, 4, 5]);
  expect(files).toBe(4);
  expect(pages).toHaveLength(1);
  expect(pages[0]?.title).toBe("Getting started with Flint");
  expect(pages[0]?.body.match(/!\[[^\]]+\]\(\/files\/[\w-]+\)/gu)).toHaveLength(
    4
  );
  expect(pages[0]?.body).toContain("alice/AC-4-link-a-pull-request");
});

test("a workspace without demo data starts empty", async () => {
  const alice = await sessionCookieFor(await createUser("alice"));

  expect(await create(alice, "acme", "Acme Corp", null)).toMatchObject({
    status: 201,
  });
  expect(await contentOf("acme")).toEqual({
    files: 0,
    issues: [],
    pages: [],
    projects: [],
  });
});

test("workspaces with the same name get distinct keys, even when created at once", async () => {
  const alice = await sessionCookieFor(await createUser("alice"));

  const responses = await Promise.all(
    ["one", "two", "three"].map(
      async (slug) => await create(alice, slug, "Acme Corp")
    )
  );

  expect(responses.map(({ status }) => status)).toEqual([201, 201, 201]);

  const keys = await Promise.all(
    ["one", "two", "three"].map(async (slug) => {
      const { issues, pages, projects } = await contentOf(slug);
      const key = projects[0]?.key ?? "";

      expect(issues[0]?.key).toBe(`${key}-1`);
      expect(pages[0]?.body).toContain(`${key}-1`);

      return key;
    })
  );

  expect(keys.toSorted()).toEqual(["AC", "AC2", "AC3"]);
}, 20_000);

test("the key keeps five characters and falls back when the name has no letters", async () => {
  const alice = await sessionCookieFor(await createUser("alice"));

  await create(alice, "acme", "Acme Corp", null);

  const [workspace] = await db<{ id: string }[]>`select id from workspaces`;
  const id = workspace?.id ?? "";

  const keys = await runTest(
    Db.transaction(
      Effect.all([
        insertDemoProject(id, "Alpha Beta Gamma Delta Echo"),
        insertDemoProject(id, "Alpha Beta Gamma Delta Echo"),
        insertDemoProject(id, "42"),
      ])
    )
  );

  expect(keys).toEqual(["ABGDE", "ABGD2", "START"]);
});

test("a taken slug creates nothing more, and a failed seed leaves no workspace", async () => {
  const alice = await sessionCookieFor(await createUser("alice"));

  await create(alice, "acme", "Acme Corp");

  const before = await contentOf("acme");

  expect(await create(alice, "acme", "Acme Corp")).toMatchObject({
    status: 409,
  });
  expect(await contentOf("acme")).toEqual(before);

  spyOn(s3, "write").mockRejectedValue(new Error("storage is down"));

  expect(await create(alice, "globex", "Globex")).toMatchObject({
    status: 500,
  });

  const [left] = await db<{ count: number }[]>`
    select count(*)::int as count from workspaces where slug = 'globex'
  `;

  expect(left?.count).toBe(0);
});

test("a seed that fails after its uploads leaves neither the workspace nor its files", async () => {
  const alice = await sessionCookieFor(await createUser("alice"));
  const keys: string[] = [];
  const write = s3.write.bind(s3);

  spyOn(s3, "write").mockImplementation(async (key, ...rest) => {
    keys.push(key);

    return await write(key, ...rest);
  });
  spyOn(issuesWrite, "createIssue").mockImplementation(() =>
    Effect.die(new Error("seed failed"))
  );

  expect(await create(alice, "globex", "Globex")).toMatchObject({
    status: 500,
  });

  mock.restore();
  await drainDeletions();

  const [left] = await db<{ count: number }[]>`
    select count(*)::int as count from workspaces where slug = 'globex'
  `;

  expect(left?.count).toBe(0);
  expect(keys).toHaveLength(4);
  expect(
    await Promise.all(keys.map(async (key) => await s3.exists(key)))
  ).toEqual([false, false, false, false]);
});

test("a client that disconnects while demo data is seeded still gets a complete workspace", async () => {
  const alice = await sessionCookieFor(await createUser("alice"));
  const issues = await lockTable("issues");
  const controller = new AbortController();

  const pending = fetchApi(
    appRequest("/api/v1/workspaces", {
      body: JSON.stringify({ demo: true, name: "Acme Corp", slug: "acme" }),
      headers: {
        "content-type": "application/json",
        cookie: alice,
        "sec-fetch-site": "same-origin",
      },
      method: "POST",
      signal: controller.signal,
    })
  );

  await issues.blocked();
  controller.abort();
  await issues.release();
  await pending;

  const { files, issues: seeded, pages, projects } = await contentOf("acme");

  expect(projects).toHaveLength(1);
  expect(seeded).toHaveLength(5);
  expect(pages).toHaveLength(1);
  expect(files).toBe(4);
});

test("a process that dies mid-seed leaves objects under a workspace that never existed, and the next sweep removes them", async () => {
  const alice = await sessionCookieFor(await createUser("alice"));
  const keys: string[] = [];
  const write = s3.write.bind(s3);

  spyOn(s3, "list").mockRejectedValue(new Error("the process is gone"));
  spyOn(s3, "write").mockImplementation(async (key, ...rest) => {
    const written = await write(key, ...rest);

    keys.push(key);

    if (keys.length === 2) {
      await db`
        select pg_terminate_backend(pid) from pg_stat_activity
        where datname = current_database() and state = 'idle in transaction'
      `;
    }

    return written;
  });

  expect(await create(alice, "globex", "Globex")).toMatchObject({
    status: 500,
  });

  mock.restore();

  const [left] = await db<{ count: number }[]>`
    select count(*)::int as count from workspaces where slug = 'globex'
  `;

  expect(left?.count).toBe(0);
  expect(keys.length).toBeGreaterThanOrEqual(2);
  expect(
    await Promise.all(keys.map(async (key) => await s3.exists(key)))
  ).toEqual(keys.map(() => true));

  await sweepStorage(new Date(Date.now() + 60_000));
  await drainDeletions();

  expect(
    await Promise.all(keys.map(async (key) => await s3.exists(key)))
  ).toEqual(keys.map(() => false));
});

const liveQueue = async () => {
  const rows = await db<
    { key: string }[]
  >`select storage_key as key from object_deletions where deleted_at is null`;

  return rows.map(({ key }) => key);
};

test("a seed that succeeds leaves no queue entries, and one that is discarded leaves none once drained", async () => {
  const alice = await sessionCookieFor(await createUser("alice"));

  expect(await create(alice, "acme", "Acme Corp")).toMatchObject({
    status: 201,
  });
  expect(await liveQueue()).toEqual([]);

  spyOn(issuesWrite, "createIssue").mockImplementation(() =>
    Effect.die(new Error("seed failed"))
  );

  expect(await create(alice, "globex", "Globex")).toMatchObject({
    status: 500,
  });
  mock.restore();
  await drainDeletions();

  expect(await liveQueue()).toEqual([]);
});

test("demo data is seeded on a pool of one connection", async () => {
  const userId = await createUser("alice");
  const pool = makePool(process.env["DATABASE_URL"] ?? "", 1);

  const oneConnection = ObjectDeletionsLayer.pipe(
    Layer.provideMerge(DbFromPool),
    Layer.provideMerge(Layer.succeed(DbPool, pool))
  );

  try {
    const outcome = await Promise.race([
      runTest(
        createWorkspace(
          { userId },
          { demo: true, name: "Acme", slug: "acme" }
        ).pipe(Effect.provide(oneConnection), Effect.as("created"))
      ),
      Bun.sleep(10_000).then(() => "stuck waiting for a second connection"),
    ]);

    expect(outcome).toBe("created");
    expect(
      await db`select 1 from attachments a join workspaces w on w.id = a.workspace_id where w.slug = 'acme'`
    ).toHaveLength(4);
  } finally {
    await pool.close({ timeout: 1 });
  }
}, 20_000);

test("a demo upload that loses its intent answers 503 as declared, creates no workspace and leaves no object", async () => {
  const cookie = await sessionCookieFor(await createUser("alice"));
  const write = s3.write.bind(s3);
  const written: string[] = [];

  spyOn(s3, "write").mockImplementation(async (key, ...rest) => {
    await write(key, ...rest);
    written.push(key);
    await db`delete from object_deletions where storage_key = ${key}`;

    return 0;
  });

  try {
    const answer = await create(cookie, "acme", "Acme");

    mock.restore();
    expect(answer).toMatchObject({
      body: { error: { code: "unavailable" } },
      status: 503,
    });
    expect(await db`select 1 from workspaces where slug = 'acme'`).toHaveLength(
      0
    );

    await drainDeletions();

    expect(written).toHaveLength(4);
    expect(
      await Promise.all(written.map(async (key) => await s3.exists(key)))
    ).toEqual([false, false, false, false]);
  } finally {
    mock.restore();
    await deleteObjects(written);
  }
});

import { afterAll, beforeAll, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import path from "node:path";

import { SQL } from "bun";

const scratch = new URL(process.env["DATABASE_URL"] ?? "");

scratch.pathname = `${scratch.pathname}_migrations_${process.pid}`;

const name = scratch.pathname.slice(1);
const maintenance = new URL(scratch);

maintenance.pathname = "/postgres";

const server = new SQL(maintenance.href);

const reset = async () => {
  await server.unsafe(`drop database if exists ${name} with (force)`);
  await server.unsafe(`create database ${name}`);
};

beforeAll(reset);

afterAll(async () => {
  await server.unsafe(`drop database if exists ${name} with (force)`);
  await server.close();
});

const migrate = async () => {
  const child = Bun.spawn(["bun", path.join(import.meta.dir, "migrate.ts")], {
    env: { ...process.env, DATABASE_URL: scratch.href },
    stderr: "pipe",
    stdout: "pipe",
  });

  const [code, stdout] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
  ]);

  return { applied: stdout.split("applied migration").length - 1, code };
};

test("concurrent runs apply each migration once and a rerun applies none", async () => {
  const entries = await readdir(path.join(import.meta.dir, "../migrations"));
  const files = entries.filter((file) => file.endsWith(".sql")).toSorted();

  const runs = await Promise.all([migrate(), migrate()]);

  expect(runs.map(({ code }) => code)).toEqual([0, 0]);
  expect(runs.map(({ applied }) => applied).toSorted((a, b) => a - b)).toEqual([
    0,
    files.length,
  ]);

  const sql = new SQL(scratch.href);

  try {
    const rows = await sql<{ name: string }[]>`
      select name from schema_migrations order by name
    `;

    expect(rows.map((row) => row.name)).toEqual(files);
  } finally {
    await sql.close();
  }

  expect(await migrate()).toEqual({ applied: 0, code: 0 });
}, 20_000);

test("0006 keeps name-only invites in legacy_invites", async () => {
  await reset();

  const dir = path.join(import.meta.dir, "../migrations");
  const entries = await readdir(dir);

  const before = entries
    .filter((file) => file.endsWith(".sql") && file < "0006")
    .toSorted();

  const sql = new SQL(scratch.href);

  try {
    await sql`
      create table schema_migrations (
        name text primary key,
        applied_at timestamptz not null default now()
      )
    `;

    for (const file of before) {
      // oxlint-disable-next-line no-await-in-loop -- Migrations apply in order.
      await sql.file(path.join(dir, file));
      // oxlint-disable-next-line no-await-in-loop -- Migrations apply in order.
      await sql`insert into schema_migrations (name) values (${file})`;
    }

    const workspace = crypto.randomUUID();
    const admin = crypto.randomUUID();
    const createdAt = new Date("2026-01-02T03:04:05Z");

    await sql`
      insert into users (id, gitea_id, username)
      values (${admin}, '1', 'alice')
    `;
    await sql`
      insert into workspaces (id, slug, name, color)
      values (${workspace}, 'acme', 'Acme', 'blue')
    `;
    await sql`
      insert into invites (id, workspace_id, gitea_username, role, created_by, created_at)
      values (${crypto.randomUUID()}, ${workspace}, 'Carol', 'admin', ${admin}, ${createdAt})
    `;

    const run = await migrate();

    expect(run.code).toBe(0);

    expect(await sql`select count(*)::int as count from invites`).toEqual([
      { count: 0 },
    ]);
    expect(
      await sql`
        select workspace_id, gitea_username, role, created_by, created_at
        from legacy_invites
      `
    ).toEqual([
      {
        created_at: createdAt,
        created_by: admin,
        gitea_username: "Carol",
        role: "admin",
        workspace_id: workspace,
      },
    ]);
  } finally {
    await sql.close();
  }
}, 20_000);

test("0011 counts a branch as deleted only when every one of its existing links shows it deleted", async () => {
  await reset();

  const dir = path.join(import.meta.dir, "../migrations");
  const entries = await readdir(dir);

  const before = entries
    .filter((file) => file.endsWith(".sql") && file < "0010")
    .toSorted();

  const sql = new SQL(scratch.href);

  try {
    await sql`
      create table schema_migrations (
        name text primary key,
        applied_at timestamptz not null default now()
      )
    `;

    for (const file of before) {
      // oxlint-disable-next-line no-await-in-loop -- Migrations apply in order.
      await sql.file(path.join(dir, file));
      // oxlint-disable-next-line no-await-in-loop -- Migrations apply in order.
      await sql`insert into schema_migrations (name) values (${file})`;
    }

    const links = [
      ["mixed", "deleted"],
      ["mixed", null],
      ["gone", "deleted"],
      ["gone", "deleted"],
      ["live", null],
    ] as const;

    await sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;

      for (const [branch, state] of links) {
        // oxlint-disable-next-line no-await-in-loop -- Rows go in one by one inside the transaction.
        await tx`
          insert into git_links (
            id, issue_id, kind, repo_full_name, repo_url, external_id, url,
            state, occurred_at
          ) values (
            ${crypto.randomUUID()}, ${crypto.randomUUID()}, 'branch', 'acme/app',
            'http://gitea.test/acme/app', ${branch}, 'http://gitea.test', ${state},
            now()
          )
        `;
      }
    });

    const run = await migrate();

    expect(run.code).toBe(0);
    expect(
      await sql`
        select branch, creations, deletions from git_branch_counts order by branch
      `
    ).toEqual([
      { branch: "gone", creations: 1, deletions: 1 },
      { branch: "live", creations: 1, deletions: 0 },
      { branch: "mixed", creations: 1, deletions: 0 },
    ]);
  } finally {
    await sql.close();
  }
}, 20_000);

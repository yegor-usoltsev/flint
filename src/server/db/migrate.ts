import { readdir } from "node:fs/promises";
import path from "node:path";

import type { TransactionSQL } from "bun";
import { Effect } from "effect";

import { DbPool, toSqlError } from "~/server/db/db";

const applyPending = async (
  tx: TransactionSQL,
  dir: string,
  files: readonly string[]
) => {
  await tx`set local lock_timeout = 0`;
  await tx`select pg_advisory_xact_lock(hashtext('flint_migrations'))`;
  await tx`
    create table if not exists schema_migrations (
      name text primary key,
      applied_at timestamptz not null default now()
    )
  `;

  const rows: { name: string }[] = await tx`select name from schema_migrations`;
  const done = new Set(rows.map((row) => row.name));
  const known = new Set(files);
  const unknown = [...done].filter((name) => !known.has(name));

  if (unknown.length > 0) {
    throw new Error(
      `The database has applied migrations that no longer exist: ${unknown.toSorted().join(", ")}. A development database from before the final 0010 needs the repair in docs/development.md.`
    );
  }

  const pending = files.filter((file) => !done.has(file));

  for (const file of pending) {
    // oxlint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- Migrations apply in order.
    await tx.file(path.join(dir, file));
    // oxlint-disable-next-line no-await-in-loop -- Migrations apply in order.
    await tx`insert into schema_migrations (name) values (${file})`;
  }

  return pending;
};

export const migrate = (dir: string) =>
  Effect.gen(function* () {
    const pool = yield* DbPool;

    const entries = yield* Effect.tryPromise({
      catch: (cause) => new Error(`Cannot read ${dir}`, { cause }),
      try: async () => await readdir(dir),
    });

    const files = entries.filter((file) => file.endsWith(".sql")).toSorted();

    const applied = yield* Effect.tryPromise({
      catch: toSqlError,
      try: async () =>
        await pool.begin(async (tx) => await applyPending(tx, dir, files)),
    });

    yield* Effect.forEach(
      applied,
      (file) =>
        Effect.logInfo("applied migration").pipe(
          Effect.annotateLogs({ migration: file })
        ),
      { discard: true }
    );

    return applied;
  });

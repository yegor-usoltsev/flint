import type { SQL } from "bun";
import { Effect } from "effect";

import { findProject as findProjectEffect } from "~/server/access";
import { Db, legacyDb } from "~/server/db/db";
import {
  findIssue as findIssueEffect,
  selectIssue as selectIssueEffect,
} from "~/server/issues/read";
import { appRuntime } from "~/server/runtime";
import type { CoreServices } from "~/server/runtime";
import { findPageById as findPageByIdEffect } from "~/server/wiki/read";

const run = async <A, E>(effect: Effect.Effect<A, E, CoreServices>) =>
  await appRuntime().runPromise(effect);

const promised =
  <Args extends unknown[], A, E>(
    effect: (...args: Args) => Effect.Effect<A, E, CoreServices>
  ) =>
  async (...args: Args) =>
    await run(effect(...args));

export const findIssue = promised(findIssueEffect);
export const findProject = promised(findProjectEffect);
export const findPageById = promised(findPageByIdEffect);

export const selectIssue = async (client: SQL, id: string) =>
  await run(Effect.provideService(selectIssueEffect(id), Db, legacyDb(client)));

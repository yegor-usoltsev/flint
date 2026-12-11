import type { SQL } from "bun";
import { Effect } from "effect";

import type { Actor } from "~/contract/auth";
import { findProject as findProjectEffect } from "~/server/access";
import { Db, legacyDb } from "~/server/db/db";
import {
  findIssue as findIssueEffect,
  getIssue as getIssueEffect,
  listIssueEvents as listIssueEventsEffect,
  selectIssue as selectIssueEffect,
} from "~/server/issues/read";
import {
  createIssue as createIssueEffect,
  deleteIssue as deleteIssueEffect,
  lockIssue as lockIssueEffect,
  recordEvents as recordEventsEffect,
  restoreIssue as restoreIssueEffect,
  updateIssue as updateIssueEffect,
} from "~/server/issues/write";
import type { EventInput } from "~/server/issues/write";
import { appRuntime } from "~/server/runtime";
import type { CoreServices } from "~/server/runtime";

export { escapeLike, keyPattern, summaryColumns } from "~/server/issues/read";

const run = async <A, E>(effect: Effect.Effect<A, E, CoreServices>) =>
  await appRuntime().runPromise(effect);

export const promised =
  <Args extends unknown[], A, E>(
    effect: (...args: Args) => Effect.Effect<A, E, CoreServices>
  ) =>
  async (...args: Args) =>
    await run(effect(...args));

const onClient = async <A, E>(client: SQL, effect: Effect.Effect<A, E, Db>) =>
  await run(Effect.provideService(effect, Db, legacyDb(client)));

export const createIssue = promised(createIssueEffect);
export const updateIssue = promised(updateIssueEffect);
export const deleteIssue = promised(deleteIssueEffect);
export const restoreIssue = promised(restoreIssueEffect);
export const getIssue = promised(getIssueEffect);
export const findIssue = promised(findIssueEffect);
export const listIssueEvents = promised(listIssueEventsEffect);
export const findProject = promised(findProjectEffect);

export const selectIssue = async (client: SQL, id: string) =>
  await onClient(client, selectIssueEffect(id));

export const lockIssue = async (client: SQL, id: string) =>
  await onClient(client, lockIssueEffect(id));

export const recordEvents = async (
  client: SQL,
  actor: Actor,
  issueId: string,
  events: EventInput[]
) => {
  await onClient(client, recordEventsEffect(actor, issueId, events));
};

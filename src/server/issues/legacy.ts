import type { SQL } from "bun";
import { Effect } from "effect";

import type { Actor } from "~/contract/auth";
import type { CreateIssue, UpdateIssue } from "~/contract/issues";
import { Db, legacyDb } from "~/server/db/db";
import {
  findIssue as find,
  getIssue as get,
  listIssueEvents as listEvents,
  selectIssue as select,
} from "~/server/issues/read";
import {
  createIssue as create,
  deleteIssue as remove,
  lockIssue as lock,
  recordEvents as record,
  restoreIssue as restore,
  updateIssue as update,
} from "~/server/issues/write";
import type { EventInput } from "~/server/issues/write";
import { appRuntime } from "~/server/runtime";
import type { CoreServices } from "~/server/runtime";

export { escapeLike, keyPattern, summaryColumns } from "~/server/issues/read";

const run = async <A, E>(effect: Effect.Effect<A, E, CoreServices>) =>
  await appRuntime().runPromise(effect);

const onClient = async <A, E>(client: SQL, effect: Effect.Effect<A, E, Db>) =>
  await run(Effect.provideService(effect, Db, legacyDb(client)));

export const createIssue = async (
  actor: Actor,
  projectKey: string,
  input: CreateIssue
) => await run(create(actor, projectKey, input));

export const updateIssue = async (
  actor: Actor,
  key: string,
  changes: UpdateIssue
) => await run(update(actor, key, changes));

export const deleteIssue = async (actor: Actor, key: string) =>
  await run(remove(actor, key));

export const restoreIssue = async (actor: Actor, key: string) =>
  await run(restore(actor, key));

export const getIssue = async (actor: Actor, key: string) =>
  await run(get(actor, key));

export const findIssue = async (actor: Actor, key: string) =>
  await run(find(actor, key));

export const selectIssue = async (client: SQL, id: string) =>
  await onClient(client, select(id));

export const lockIssue = async (client: SQL, id: string) =>
  await onClient(client, lock(id));

export const recordEvents = async (
  client: SQL,
  actor: Actor,
  issueId: string,
  events: EventInput[]
) => {
  await onClient(client, record(actor, issueId, events));
};

export const listIssueEvents = async (actor: Actor, key: string) =>
  await run(listEvents(actor, key));

import { afterEach, beforeEach, expect, test } from "bun:test";

import { Deferred, Effect, Fiber } from "effect";

import { Db } from "~/server/db/db";
import { Realtime } from "~/server/realtime/hub";

import { config, restoreConfig } from "../../../test/config";
import {
  appRequest,
  createUser,
  fetchApi,
  resetDatabase,
  stubGiteaUsers,
} from "../../../test/helpers";
import { createToken, createWorkspace } from "../../../test/promises";
import { hub, runTest, testRuntime } from "../../../test/runtime";

beforeEach(async () => {
  await resetDatabase();
  stubGiteaUsers();
});

afterEach(() => {
  restoreConfig();
});

const readAll = async (response: Response) =>
  await new Response(response.body).text();

test("a revoke whose request is interrupted right after its commit still closes the stream", async () => {
  const aliceId = await createUser("alice");

  const workspace = await createWorkspace(
    { userId: aliceId },
    { name: "Acme", slug: "acme" }
  );

  const agent = await createToken({ userId: aliceId }, { name: "agent" });
  const controller = new AbortController();

  const stream = await fetchApi(
    appRequest("/api/v1/workspaces/acme/stream", {
      headers: { authorization: `Bearer ${agent.token}` },
      signal: controller.signal,
    })
  );

  const body = readAll(stream);
  const committed = Deferred.makeUnsafe<true>();

  const revoking = testRuntime.runFork(
    Db.transaction(
      Effect.gen(function* () {
        const db = yield* Db;

        yield* db`update api_tokens set revoked_at = now() where id = ${agent.id}`;
        yield* Db.afterCommit(Effect.sleep(20));
        yield* Db.afterCommit(Realtime.closeToken(agent.id));
        yield* Deferred.succeed(committed, true);
      })
    )
  );

  await runTest(Deferred.await(committed));
  await runTest(Fiber.interrupt(revoking));
  await runTest(
    hub.publish(workspace.id, { entity: "issue", id: "after", projectId: null })
  );

  expect(await body).toBe("retry: 3000\n\nevent: ping\ndata:\n\n");
  expect(hub.subscribers()).toEqual([]);
});

test("HEAD on the stream endpoint opens no subscription, so it never uses up the per-user stream limit", async () => {
  const aliceId = await createUser("alice");

  await createWorkspace({ userId: aliceId }, { name: "Acme", slug: "acme" });

  const agent = await createToken({ userId: aliceId }, { name: "agent" });
  const headers = { authorization: `Bearer ${agent.token}` };

  config.streamsPerUser = 2;

  const statuses: number[] = [];

  for (let attempt = 0; attempt < 5; attempt += 1) {
    // oxlint-disable-next-line no-await-in-loop -- The heads run one after another, as a prober would.
    const head = await fetchApi(
      appRequest("/api/v1/workspaces/acme/stream", { headers, method: "HEAD" })
    );

    statuses.push(head.status);
  }

  expect(statuses).toEqual([200, 200, 200, 200, 200]);
  expect(hub.subscribers()).toEqual([]);

  const controller = new AbortController();

  const stream = await fetchApi(
    appRequest("/api/v1/workspaces/acme/stream", {
      headers,
      signal: controller.signal,
    })
  );

  expect(stream.status).toBe(200);
  controller.abort();
  await stream.body?.cancel();
});

import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";

import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";

import { isApiFailure, statusOf } from "~/contract/errors";
import { Realtime } from "~/server/realtime/hub";
import { Presence, PresenceLayer } from "~/server/realtime/presence";

import {
  createUser,
  resetDatabase,
  stubGiteaUsers,
} from "../../../test/helpers";
import {
  addMember,
  createWorkspace,
  listPresence,
  presenceTtlMs,
  sweepPresence,
  updatePresence,
} from "../../../test/promises";
import { hub } from "../../../test/runtime";

const issueId = "01a1abf7-471a-72d0-9d84-03cee588953d";
const projectId = "01a1761a-d79c-72ae-aa56-1c8b5eeb281c";
const tabA = "01a1761a-0000-7000-8000-00000000000a";
const tabB = "01a1761a-0000-7000-8000-00000000000b";

beforeEach(async () => {
  await sweepPresence(Number.POSITIVE_INFINITY);
  await resetDatabase();
  stubGiteaUsers();
});

afterEach(async () => {
  await sweepPresence(Number.POSITIVE_INFINITY);
  mock.restore();
});

const setup = async () => {
  const alice = { userId: await createUser("alice") };
  const bob = { userId: await createUser("bob") };
  const mallory = { userId: await createUser("mallory") };

  await createWorkspace(alice, { name: "Acme", slug: "acme" });
  await addMember(alice, "acme", { role: "member", username: "bob" });

  const events = spyOn(hub, "publish").mockReturnValue(Effect.void);

  const published = () =>
    events.mock.calls.map(([, event]) => [event.id, event.userIds]);

  return { alice, bob, mallory, published };
};

test("publishes only when the viewers of a target change", async () => {
  const { alice, bob, published } = await setup();

  await updatePresence(alice, "acme", { tab: tabA, targetIds: [issueId] });
  await updatePresence(alice, "acme", { tab: tabA, targetIds: [issueId] });
  await updatePresence(alice, "acme", { tab: tabB, targetIds: [issueId] });
  await updatePresence(bob, "acme", { tab: tabA, targetIds: [issueId] });

  expect(published()).toEqual([
    [issueId, [alice.userId]],
    [issueId, [alice.userId, bob.userId]],
  ]);
  expect(await listPresence(bob, "acme")).toEqual([
    { targetId: issueId, userIds: [alice.userId, bob.userId] },
  ]);

  await updatePresence(alice, "acme", { tab: tabA, targetIds: [] });
  await updatePresence(alice, "acme", { tab: tabB, targetIds: [projectId] });

  expect(published().slice(2)).toEqual([
    [issueId, [bob.userId]],
    [projectId, [alice.userId]],
  ]);
});

test("a tab that stops reporting expires in one sweep", async () => {
  const { alice, bob, published } = await setup();
  const start = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(start);

  await updatePresence(alice, "acme", {
    tab: tabA,
    targetIds: [projectId, issueId],
  });
  await updatePresence(bob, "acme", { tab: tabA, targetIds: [projectId] });
  clock.mockReturnValue(start + presenceTtlMs / 2);
  await sweepPresence();
  await updatePresence(bob, "acme", { tab: tabA, targetIds: [projectId] });

  expect(published()).toHaveLength(3);

  await sweepPresence(start + presenceTtlMs);

  expect(published().slice(3)).toEqual([
    [projectId, [bob.userId]],
    [issueId, []],
  ]);
  expect(await listPresence(bob, "acme")).toEqual([
    { targetId: projectId, userIds: [bob.userId] },
  ]);
});

const status = async (call: Promise<unknown>) => {
  try {
    await call;

    return 200;
  } catch (error) {
    return isApiFailure(error) ? statusOf[error._tag] : 500;
  }
};

test("outsiders get 404 and leave no presence", async () => {
  const { alice, mallory, published } = await setup();

  expect(
    await status(
      updatePresence(mallory, "acme", { tab: tabA, targetIds: [issueId] })
    )
  ).toBe(404);
  expect(await status(listPresence(mallory, "acme"))).toBe(404);
  expect(await listPresence(alice, "acme")).toEqual([]);
  expect(published()).toEqual([]);
});

test("the periodic sweep removes tabs that expired after it started, without a manual sweep", async () => {
  const userIds: (readonly string[] | undefined)[] = [];

  const runtime = ManagedRuntime.make(
    PresenceLayer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          TestClock.layer(),
          Layer.succeed(Realtime, {
            ...hub,
            publish: (_workspaceId, event) =>
              Effect.sync(() => {
                userIds.push(event.userIds);
              }),
          })
        )
      )
    )
  );

  try {
    const presence = await runtime.runPromise(Presence);

    await runtime.runPromise(
      presence.set("workspace", "tab", {
        expiresAt: Date.now() - 1,
        targetIds: ["page"],
        userId: "viewer",
      })
    );
    expect(presence.list("workspace")).toHaveLength(1);

    await runtime.runPromise(
      Effect.andThen(TestClock.adjust("10 seconds"), Effect.yieldNow)
    );
    await Bun.sleep(5);

    expect(presence.list("workspace")).toEqual([]);
    expect(userIds).toEqual([["viewer"], []]);
  } finally {
    await runtime.dispose();
  }
});

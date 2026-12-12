import { Context, Effect, FiberSet, Layer } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import type { Actor } from "~/contract/auth";
import { RateLimited } from "~/contract/errors";
import type {
  Presence as PresenceEntry,
  UpdatePresence,
} from "~/contract/presence";
import { requireWorkspace } from "~/server/access";
import { withActor } from "~/server/http/actor";
import type { GroupLayer } from "~/server/http/actor";
import { Realtime } from "~/server/realtime/hub";

export const presenceTtlMs = 45_000;

const sweepInterval = "10 seconds";
const tabsPerUser = 20;

interface Tab {
  expiresAt: number;
  targetIds: string[];
  userId: string;
}

interface PresenceStore {
  readonly list: (workspaceId: string) => PresenceEntry[];
  readonly set: (
    workspaceId: string,
    key: string,
    tab: Tab | undefined
  ) => Effect.Effect<void>;
  readonly sweep: (now?: number) => Effect.Effect<void>;
  readonly tabsOf: (workspaceId: string, userId: string) => readonly string[];
}

export class Presence extends Context.Service<Presence, PresenceStore>()(
  "flint/Presence"
) {}

export const PresenceLayer = Layer.effect(
  Presence,
  Effect.gen(function* () {
    const hub = yield* Realtime;
    const fibers = yield* FiberSet.make();
    const fork = yield* FiberSet.runtime(fibers)();
    const workspaces = new Map<string, Map<string, Tab>>();
    let sweeping = false;

    const viewers = (workspaceId: string, targetId: string) => [
      ...new Set(
        [...(workspaces.get(workspaceId)?.values() ?? [])].flatMap((tab) =>
          tab.targetIds.includes(targetId) ? [tab.userId] : []
        )
      ),
    ];

    const set = (workspaceId: string, key: string, tab: Tab | undefined) =>
      Effect.suspend(() => {
        const tabs = workspaces.get(workspaceId) ?? new Map<string, Tab>();

        const touched = [
          ...new Set([
            ...(tabs.get(key)?.targetIds ?? []),
            ...(tab?.targetIds ?? []),
          ]),
        ];

        const before = touched.map((id) => viewers(workspaceId, id).length);

        if (tab === undefined) {
          tabs.delete(key);
        } else {
          tabs.set(key, tab);
        }

        if (tabs.size === 0) {
          workspaces.delete(workspaceId);
        } else {
          workspaces.set(workspaceId, tabs);
        }

        return Effect.forEach(
          touched.entries(),
          ([index, targetId]) => {
            const userIds = viewers(workspaceId, targetId);

            return userIds.length === before[index]
              ? Effect.void
              : hub.publish(workspaceId, {
                  entity: "presence",
                  id: targetId,
                  projectId: null,
                  userIds,
                });
          },
          { discard: true }
        );
      });

    const expired = (at: number) =>
      [...workspaces].flatMap(([workspaceId, tabs]) =>
        [...tabs].flatMap(([key, tab]) =>
          tab.expiresAt <= at ? [{ key, workspaceId }] : []
        )
      );

    const sweep = (now?: number) =>
      Effect.suspend(() =>
        Effect.forEach(
          expired(now ?? Date.now()),
          ({ key, workspaceId }) => set(workspaceId, key, undefined),
          { discard: true }
        )
      );

    const sweeper: Effect.Effect<void> = Effect.sleep(sweepInterval).pipe(
      Effect.andThen(sweep()),
      Effect.andThen(
        Effect.suspend(() => {
          if (workspaces.size > 0) {
            return sweeper;
          }

          sweeping = false;

          return Effect.void;
        })
      )
    );

    return Presence.of({
      list: (workspaceId) => {
        const targetIds = new Set(
          [...(workspaces.get(workspaceId)?.values() ?? [])].flatMap(
            (tab) => tab.targetIds
          )
        );

        return [...targetIds].map((targetId) => ({
          targetId,
          userIds: viewers(workspaceId, targetId),
        }));
      },
      set: (workspaceId, key, tab) =>
        Effect.andThen(
          set(workspaceId, key, tab),
          Effect.sync(() => {
            if (!sweeping && workspaces.size > 0) {
              sweeping = true;
              fork(sweeper);
            }
          })
        ),
      sweep,
      tabsOf: (workspaceId, userId) =>
        [...(workspaces.get(workspaceId) ?? [])].flatMap(([key, tab]) =>
          tab.userId === userId ? [key] : []
        ),
    });
  })
);

export const sweepPresence = (now?: number) =>
  Effect.flatMap(Presence, (presence) => presence.sweep(now));

export const updatePresence = Effect.fn("updatePresence")(function* (
  actor: Actor,
  slug: string,
  { tab, targetIds }: UpdatePresence
) {
  const presence = yield* Presence;
  const workspace = yield* requireWorkspace(actor, slug);
  const key = `${actor.userId} ${tab}`;
  const tabs = presence.tabsOf(workspace.id, actor.userId);

  if (targetIds.length === 0) {
    return yield* presence.set(workspace.id, key, undefined);
  }

  if (!tabs.includes(key) && tabs.length >= tabsPerUser) {
    return yield* new RateLimited({
      code: "rate_limited",
      message: `Up to ${tabsPerUser} tabs per account show presence`,
    });
  }

  return yield* presence.set(workspace.id, key, {
    expiresAt: Date.now() + presenceTtlMs,
    targetIds: [...new Set(targetIds)],
    userId: actor.userId,
  });
});

export const listPresence = Effect.fn("listPresence")(function* (
  actor: Actor,
  slug: string
) {
  const presence = yield* Presence;
  const workspace = yield* requireWorkspace(actor, slug);

  return presence.list(workspace.id);
});

export const PresenceHandlers: GroupLayer<"presence"> = HttpApiBuilder.group(
  FlintApi,
  "presence",
  (handlers) =>
    handlers
      .handle("list", ({ params }) =>
        withActor((actor) => listPresence(actor, params.slug))
      )
      .handle("update", ({ params, payload }) =>
        withActor((actor) => updatePresence(actor, params.slug, payload))
      )
);

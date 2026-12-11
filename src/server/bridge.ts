import { Effect } from "effect";

import type { RealtimeEvent } from "~/lib/api-types";
import { refreshEmbedding } from "~/server/embeddings.server";
import type { EmbeddedKind } from "~/server/embeddings.server";
import {
  closeWorkspace,
  disconnect,
  publish,
  publishToUser,
} from "~/server/realtime.server";
import { deleteObjects } from "~/server/s3.server";

export const publishEvent = (workspaceId: string, event: RealtimeEvent) =>
  Effect.sync(() => {
    publish(workspaceId, event);
  });

export const publishToUserEvent = (userId: string, event: RealtimeEvent) =>
  Effect.sync(() => {
    publishToUser(userId, event);
  });

export const refreshEmbeddingLater = (kind: EmbeddedKind, id: string) =>
  Effect.sync(() => {
    void refreshEmbedding(kind, id);
  });

export const deleteStoredObjects = (keys: readonly string[]) =>
  keys.length === 0
    ? Effect.void
    : Effect.promise(async () => {
        await deleteObjects([...keys]);
      });

export const closeMemberStreams = (workspaceId: string, userId: string) =>
  Effect.sync(() => {
    disconnect(workspaceId, userId);
  });

export const closeWorkspaceStreams = (workspaceId: string) =>
  Effect.sync(() => {
    closeWorkspace(workspaceId);
  });

export const closeTokenStreams = (_tokenId: string) => Effect.void;

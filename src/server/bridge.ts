import { Effect } from "effect";

import type { RealtimeEvent } from "~/lib/api-types";
import { refreshEmbedding } from "~/server/embeddings.server";
import type { EmbeddedKind } from "~/server/embeddings.server";
import { publish } from "~/server/realtime.server";

export const publishEvent = (workspaceId: string, event: RealtimeEvent) =>
  Effect.sync(() => {
    publish(workspaceId, event);
  });

export const refreshEmbeddingLater = (kind: EmbeddedKind, id: string) =>
  Effect.sync(() => {
    void refreshEmbedding(kind, id);
  });

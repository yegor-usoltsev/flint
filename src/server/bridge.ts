import { Effect } from "effect";

import { refreshEmbedding } from "~/server/embeddings.server";
import type { EmbeddedKind } from "~/server/embeddings.server";
import { deleteObjects } from "~/server/s3.server";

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

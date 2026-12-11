import { Effect } from "effect";

import { refreshEmbedding } from "~/server/embeddings.server";
import type { EmbeddedKind } from "~/server/embeddings.server";

export const refreshEmbeddingLater = (kind: EmbeddedKind, id: string) =>
  Effect.sync(() => {
    void refreshEmbedding(kind, id);
  });

import { Effect } from "effect";

import {
  backfillEmbeddings,
  embeddingsEnabled,
} from "~/server/embeddings.server";
import { env } from "~/server/env.server";
import { runApp } from "~/server/runtime";

if (!embeddingsEnabled()) {
  throw new Error("Set OPENROUTER_API_KEY to compute embeddings");
}

const count = await runApp(
  Effect.promise(async () => await backfillEmbeddings())
);

console.info(
  `Embedded ${count} issues and wiki pages with ${env.EMBEDDING_MODEL}`
);

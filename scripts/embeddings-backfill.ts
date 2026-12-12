import { Effect } from "effect";

import { Config } from "~/server/config";
import { Embeddings } from "~/server/integrations/openrouter";
import { runApp } from "~/server/runtime";

const { count, model } = await runApp(
  Effect.gen(function* () {
    const embeddings = yield* Embeddings;
    const config = yield* Config;

    if (!embeddings.enabled()) {
      return yield* Effect.die(
        new Error("Set OPENROUTER_API_KEY to compute embeddings")
      );
    }

    return { count: yield* embeddings.backfill, model: config.embeddingModel };
  })
);

console.info(`Embedded ${count} issues and wiki pages with ${model}`);

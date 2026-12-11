import { Effect } from "effect";

import { Embeddings } from "~/server/integrations/openrouter";

import { runTest } from "./runtime";

export const embed = async (texts: string[]) =>
  await runTest(
    Effect.flatMap(Embeddings, (embeddings) =>
      embeddings.embed(texts, { retry: false })
    )
  );

export const settleEmbeddings = async () => {
  await runTest(Effect.flatMap(Embeddings, (embeddings) => embeddings.settle));
};

export const backfillEmbeddings = async () =>
  await runTest(
    Effect.flatMap(Embeddings, (embeddings) => embeddings.backfill)
  );

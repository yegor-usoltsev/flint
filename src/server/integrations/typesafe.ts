import { Effect, Schema } from "effect";
import { FetchHttpClient, HttpClientRequest } from "effect/http";

import { requireOk, sendJson, UpstreamError } from "~/server/integrations/http";

const ProbabilitySchema = Schema.Number.pipe(
  Schema.check(Schema.isBetween({ maximum: 1, minimum: 0 }))
);

const AnswersSchema = Schema.Struct({
  answers: Schema.Record(
    Schema.String,
    Schema.Union([
      Schema.Struct({
        choice: Schema.String,
        probabilities: Schema.Record(Schema.String, ProbabilitySchema),
        type: Schema.Literal("choice"),
      }),
      Schema.Struct({
        noul: ProbabilitySchema,
        type: Schema.Literal("noul"),
      }),
      Schema.Struct({ type: Schema.Literal("refusal") }),
    ])
  ),
});

export type JevAnswers = (typeof AnswersSchema.Type)["answers"];

export interface JevState {
  readonly description: string;
  readonly descriptionTruncated: boolean;
  readonly labels: readonly string[];
  readonly project: { readonly key: string; readonly name: string };
  readonly title: string;
}

export interface JevQuestion {
  readonly criteria?: Readonly<Record<string, string>>;
  readonly instructions: string;
  readonly type: "choice" | "noul";
}

const decodeAnswers = Schema.decodeUnknownEffect(AnswersSchema);

export const askJev = Effect.fn("askJev")(function* (
  apiKey: string,
  state: JevState,
  questions: Readonly<Record<string, JevQuestion>>
) {
  const request = HttpClientRequest.post(
    "https://api.typesafe.ai/v1/systemone"
  ).pipe(
    HttpClientRequest.bearerToken(apiKey),
    HttpClientRequest.bodyJsonUnsafe({ model: "jev-latest", questions, state })
  );

  const response = yield* sendJson("Jev", request, "15 seconds").pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" })
  );

  const body = yield* requireOk("Jev", response);

  const { answers } = yield* decodeAnswers(body).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamError({
          cause,
          message: "Jev returned an unexpected body",
          status: response.status,
        })
    )
  );

  return answers;
});

import { Cause, Context, Effect, Exit, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
} from "effect/http";
import { HttpApiClient } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import {
  envelopeOf,
  isApiFailure,
  issueMessage,
  statusOf,
} from "~/contract/errors";
import type { Envelope } from "~/contract/errors";

export type FlintClient = HttpApiClient.ForApi<typeof FlintApi>;

export type Failure =
  | {
      readonly envelope: Envelope;
      readonly kind: "api";
      readonly status: number;
    }
  | { readonly kind: "http"; readonly status: number }
  | { readonly error: Error; readonly kind: "defect" | "transport" };

export const failureOf = (cause: Cause.Cause<unknown>): Failure => {
  const error = cause.reasons.find(Cause.isFailReason)?.error;

  if (isApiFailure(error)) {
    return {
      envelope: envelopeOf(error),
      kind: "api",
      status: statusOf[error._tag],
    };
  }

  if (Schema.isSchemaError(error)) {
    return {
      envelope: {
        error: { code: "invalid_request", message: issueMessage(error.issue) },
      },
      kind: "api",
      status: 400,
    };
  }

  if (HttpClientError.isHttpClientError(error)) {
    const { response } = error;

    if (response !== undefined) {
      return { kind: "http", status: response.status };
    }

    const reason: unknown =
      "cause" in error.reason ? error.reason.cause : undefined;

    return {
      error:
        reason instanceof Error ? reason : new TypeError("Failed to fetch"),
      kind: "transport",
    };
  }

  const defect = Cause.squash(cause);

  if (
    defect instanceof Error &&
    defect.message.startsWith("Invalid path parameter")
  ) {
    return {
      envelope: {
        error: { code: "not_found", message: "No such API endpoint" },
      },
      kind: "api",
      status: 404,
    };
  }

  return {
    error: defect instanceof Error ? defect : new Error(String(defect)),
    kind: "defect",
  };
};

export const RequestHeaders = Context.Reference<
  Readonly<Record<string, string>>
>("flint/RequestHeaders", { defaultValue: () => ({}) });

export const present = <Payload extends object>(payload: Payload) =>
  // SAFETY: only fields whose value is undefined are dropped, so every remaining field keeps its type.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- See the SAFETY note.
  Object.fromEntries(
    Object.entries(payload).filter(([, field]) => field !== undefined)
  ) as Payload;

export const makeFlintClient = (baseUrl: string) =>
  HttpApiClient.make(FlintApi, {
    baseUrl,
    transformClient: HttpClient.mapRequestEffect((request) =>
      Effect.map(RequestHeaders, (headers) =>
        HttpClientRequest.setHeaders(request, headers)
      )
    ),
    transformResponse: Effect.catchIf(Schema.isSchemaError, (mismatch) =>
      Effect.die(
        new Error(
          `The server answered outside the API contract: ${mismatch.message}`,
          {
            cause: mismatch,
          }
        )
      )
    ),
  }).pipe(Effect.provide(FetchHttpClient.layer));

export const runFlint = async <A, E>(
  effect: Effect.Effect<A, E>,
  fail: (failure: Failure) => Error
) => {
  const exit = await Effect.runPromiseExit(effect);

  if (Exit.isSuccess(exit)) {
    return exit.value;
  }

  throw fail(failureOf(exit.cause));
};

import { Data, Effect } from "effect";
import type { Duration } from "effect";
import { HttpClient } from "effect/http";
import type { HttpClientRequest } from "effect/http";

export class UpstreamError extends Data.TaggedError("UpstreamError")<{
  readonly cause?: unknown;
  readonly message: string;
  readonly status: number | null;
}> {}

export const isTransient = (error: UpstreamError) =>
  error.status === null ||
  error.status === 408 ||
  error.status === 429 ||
  error.status >= 500;

export interface UpstreamResponse {
  readonly body: unknown;
  readonly status: number;
}

export const sendJson = (
  service: string,
  request: HttpClientRequest.HttpClientRequest,
  timeout: Duration.Input
) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(request);

    const body: unknown =
      response.status >= 200 && response.status < 300
        ? yield* response.json
        : null;

    return { body, status: response.status } satisfies UpstreamResponse;
  }).pipe(
    Effect.timeout(timeout),
    Effect.mapError(
      (cause) =>
        new UpstreamError({
          cause,
          message: `${service} did not answer: ${cause.message}`,
          status: null,
        })
    )
  );

export const requireOk = (service: string, response: UpstreamResponse) =>
  response.status >= 200 && response.status < 300
    ? Effect.succeed(response.body)
    : Effect.fail(
        new UpstreamError({
          message: `${service} returned HTTP ${response.status}`,
          status: response.status,
        })
      );

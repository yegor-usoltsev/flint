import { Data, Effect, Option, Schema } from "effect";
import type { Duration } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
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

const isSuccess = (status: number) => status >= 200 && status < 300;

const unreachable = (service: string, cause: Error) =>
  new UpstreamError({
    cause,
    message: `${service} did not answer: ${cause.message}`,
    status: null,
  });

const discard = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.ignore(
    Effect.tryPromise(
      async () =>
        await Option.getOrUndefined(
          HttpClientResponse.toWeb(response)
        )?.body?.cancel()
    )
  );

const decodeJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Json)
);

const readJson = (
  service: string,
  response: HttpClientResponse.HttpClientResponse
) =>
  Effect.gen(function* () {
    const text = yield* Effect.mapError(response.text, (cause) =>
      unreachable(service, cause)
    );

    if (text === "") {
      return null;
    }

    return yield* decodeJson(text).pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamError({
            cause,
            message: `${service} returned a body that is not JSON`,
            status: response.status,
          })
      )
    );
  });

export const sendJson = (
  service: string,
  request: HttpClientRequest.HttpClientRequest,
  timeout: Duration.Input
) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;

    const response = yield* Effect.mapError(client.execute(request), (cause) =>
      unreachable(service, cause)
    );

    if (!isSuccess(response.status)) {
      yield* discard(response);

      return { body: null, status: response.status } satisfies UpstreamResponse;
    }

    const body = yield* readJson(service, response);

    return { body, status: response.status } satisfies UpstreamResponse;
  }).pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () =>
        Effect.fail(
          unreachable(service, new Error(`no answer within the timeout`))
        ),
    })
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

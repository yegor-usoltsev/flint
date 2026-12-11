import { Cause, Effect } from "effect";
import { HttpServerRequest } from "effect/http";

import type { Actor } from "~/contract/auth";
import { isApiFailure, statusOf } from "~/contract/errors";
import type { ApiFailure } from "~/contract/errors";
import { Config } from "~/server/config";
import { authenticate } from "~/server/http/auth";
import { appRuntime } from "~/server/runtime";
import type { CoreServices } from "~/server/runtime";

const noStore = { "Cache-Control": "no-store" };

let appOrigin: string | undefined;

const ownOrigin = () =>
  (appOrigin ??= new URL(appRuntime().runSync(Config).appUrl).origin);

export const errorResponse = (
  status: number,
  code: string,
  message: string,
  // oxlint-disable-next-line anti-slop/no-object-parameters -- A 409 carries whichever canonical object conflicted.
  current?: object
) =>
  Response.json(
    { error: { code, current, message } },
    { headers: noStore, status }
  );

export const methodNotAllowed = () =>
  errorResponse(405, "method_not_allowed", "Method not allowed");

export const isSameOrigin = (request: Request) => {
  const site = request.headers.get("sec-fetch-site");

  if (site !== null) {
    return site === "same-origin";
  }

  return request.headers.get("origin") === ownOrigin();
};

export const readLimited = async (request: Request, maxBytes: number) => {
  if (Number(request.headers.get("content-length")) > maxBytes) {
    return null;
  }

  const chunks: Uint8Array[] = [];
  let size = 0;

  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;

    if (size > maxBytes) {
      return null;
    }

    chunks.push(chunk);
  }

  return new Uint8Array(Bun.concatArrayBuffers(chunks));
};

const failureResponse = (cause: Cause.Cause<unknown>) => {
  const failure = cause.reasons.find(Cause.isFailReason)?.error;

  if (isApiFailure(failure)) {
    return Effect.succeed(
      errorResponse(
        statusOf[failure._tag],
        failure.code,
        failure.message,
        failure._tag === "Conflict" && failure.current instanceof Object
          ? failure.current
          : undefined
      )
    );
  }

  if (Cause.hasInterruptsOnly(cause)) {
    return Effect.failCause(cause);
  }

  return Effect.logError("API request failed", {
    err: Cause.squash(cause),
  }).pipe(Effect.as(errorResponse(500, "internal", "Internal server error")));
};

export const resolveActor = async (request: Request): Promise<Actor> =>
  await appRuntime().runPromise(
    authenticate(HttpServerRequest.fromWeb(request))
  );

interface PlainContext<Params> {
  actor: Actor;
  params: Params;
  request: Request;
}

export const plainRoute =
  <Params = object>(
    handle: (
      context: PlainContext<Params>
    ) => Effect.Effect<Response, ApiFailure | Error, CoreServices>
  ) =>
  async ({ params, request }: { params: Params; request: Request }) =>
    await appRuntime().runPromise(
      authenticate(HttpServerRequest.fromWeb(request)).pipe(
        Effect.flatMap((actor) => handle({ actor, params, request })),
        Effect.catchCause(failureResponse)
      ),
      { signal: request.signal }
    );

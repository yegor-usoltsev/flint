import { ByteSize, Cause, Effect, Layer } from "effect";
import {
  HttpIncomingMessage,
  HttpServerError,
  HttpServerRequest,
} from "effect/http";
import { HttpApiError } from "effect/http-api";

import { Authentication, CurrentActor } from "~/contract/auth";
import type { Actor } from "~/contract/auth";
import {
  Conflict,
  forbidden,
  Forbidden,
  Internal,
  InvalidRequest,
  isApiFailure,
  issueMessage,
  TooLarge,
  Unauthorized,
  UnsupportedMediaType,
} from "~/contract/errors";
import { Config } from "~/server/config";
import { Db } from "~/server/db/db";
import { hashToken } from "~/server/secrets";

export const maxJsonBytes = 4 * 1024 * 1024;

const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);
const sessionCookie = "flint_session";

export const unauthorized = (message: string) =>
  new Unauthorized({ code: "unauthorized", message });

const isSameOrigin = (
  headers: Readonly<Record<string, string | undefined>>,
  appOrigin: string
) => {
  const site = headers["sec-fetch-site"];

  return site === undefined
    ? headers["origin"] === appOrigin
    : site === "same-origin";
};

interface TokenRow {
  id: string;
  readOnly: boolean;
  restricted: boolean;
  stale: boolean;
  userId: string;
  workspaceIds: string[];
}

export const tokenActor = Effect.fnUntraced(function* (header: string) {
  const db = yield* Db;
  const token = /^Bearer\s+(?<token>\S+)$/iu.exec(header)?.groups?.["token"];

  const [row] =
    token === undefined
      ? []
      : yield* db<TokenRow>`
          select t.id, t.user_id as "userId", t.restricted,
            t.read_only as "readOnly",
            (t.last_used_at is null
              or t.last_used_at < now() - interval '1 minute') as stale,
            array(
              select a.workspace_id::text from api_token_workspaces a
              where a.token_id = t.id
            ) as "workspaceIds"
          from api_tokens t
          where token_hash = ${hashToken(token)} and revoked_at is null
        `;

  if (row === undefined) {
    return yield* unauthorized("Invalid API token");
  }

  if (row.stale) {
    yield* db`
      update api_tokens set last_used_at = now()
      where id = ${row.id} and revoked_at is null
        and (last_used_at is null or last_used_at < now() - interval '1 minute')
    `;
  }

  const actor = {
    readOnly: row.readOnly,
    tokenId: row.id,
    userId: row.userId,
  };

  return row.restricted
    ? { ...actor, workspaceIds: [...row.workspaceIds] }
    : actor;
});

const sessionActor = Effect.fnUntraced(function* (
  token: string,
  legacy: boolean
) {
  const db = yield* Db;
  const sessionId = hashToken(token);

  const [row] = yield* db<{ userId: string }>`
    select user_id as "userId" from sessions
    where token_hash = ${sessionId} and expires_at > now()
      and (${!legacy} or legacy_cookie)
  `;

  return row === undefined ? null : { sessionId, userId: row.userId };
});

export const authenticate = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest
) {
  const config = yield* Config;
  const { headers } = request;
  const { authorization } = headers;

  if (authorization !== undefined) {
    return yield* tokenActor(authorization);
  }

  const secure = config.appUrl.startsWith("https:");

  const token =
    request.cookies[secure ? `__Host-${sessionCookie}` : sessionCookie];

  const legacyToken = secure ? request.cookies[sessionCookie] : undefined;

  const cookie =
    token === undefined
      ? { legacy: true, value: legacyToken }
      : { legacy: false, value: token };

  const session =
    cookie.value === undefined
      ? null
      : yield* sessionActor(cookie.value, cookie.legacy);

  if (session === null) {
    return yield* unauthorized("Sign in required");
  }

  const unsafe = !safeMethods.has(request.method);

  if (unsafe && !isSameOrigin(headers, new URL(config.appUrl).origin)) {
    return yield* new Forbidden({
      code: "forbidden",
      message: "Cross-site request rejected",
    });
  }

  const expectedUser = headers["x-flint-user"];

  if (unsafe && expectedUser !== undefined && expectedUser !== session.userId) {
    return yield* new Conflict({
      code: "user_changed",
      message: "Signed in as another user",
    });
  }

  return session satisfies Actor;
});

const internal = new Internal({
  code: "internal",
  message: "Internal server error",
});

const tooLarge = new TooLarge({
  code: "too_large",
  message: "Request body is too large",
});

const unsupportedMediaType = (request: HttpServerRequest.HttpServerRequest) =>
  new UnsupportedMediaType({
    code: "unsupported_media_type",
    message: `Content-Type ${request.headers["content-type"] ?? "(none)"} is not supported here`,
  });

const tooLargeBody = (cause: Cause.Cause<unknown>) =>
  cause.reasons.some(
    (reason) =>
      Cause.isDieReason(reason) &&
      reason.defect instanceof HttpServerError.HttpServerError &&
      reason.defect.reason._tag === "RequestParseError" &&
      reason.defect.reason.reason === "BodyTooLarge"
  );

const invalidRequest = (error: HttpApiError.HttpApiSchemaError) => {
  const message = issueMessage(error.cause.issue);

  return new InvalidRequest({
    code: "invalid_request",
    message:
      message === "Expected a valid JSON body"
        ? "Request body must be JSON"
        : message,
  });
};

const failed = (cause: Cause.Cause<unknown>) =>
  Effect.andThen(
    Effect.logError("API request failed", { err: Cause.squash(cause) }),
    Effect.fail(internal)
  );

type BoundaryFailure = Internal | InvalidRequest | TooLarge;

const toApiFailure = <E>(
  cause: Cause.Cause<E>
): Effect.Effect<never, E | BoundaryFailure> => {
  const failure = cause.reasons.find(Cause.isFailReason)?.error;

  if (Cause.hasInterruptsOnly(cause) || isApiFailure(failure)) {
    return Effect.failCause(cause);
  }

  if (
    HttpApiError.HttpApiSchemaError.is(failure) &&
    failure.kind !== "Body" &&
    failure.kind !== "ResponseHeaders"
  ) {
    return Effect.fail(invalidRequest(failure));
  }

  if (tooLargeBody(cause)) {
    return Effect.fail(tooLarge);
  }

  return failed(cause);
};

export const AuthenticationLive = Layer.effect(
  Authentication,
  Effect.gen(function* () {
    const context = yield* Effect.context<Config | Db>();

    return (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;

        const actor: Actor = yield* authenticate(request).pipe(
          Effect.provideContext(context),
          Effect.catchTag("SqlError", (error) => Effect.die(error))
        );

        const safe = safeMethods.has(request.method);

        if (!safe && actor.readOnly === true) {
          return yield* forbidden("This API token can only read");
        }

        const handled = httpEffect.pipe(
          Effect.provideService(CurrentActor, actor),
          Effect.provideService(
            HttpIncomingMessage.MaxBodySize,
            ByteSize.bytes(maxJsonBytes)
          )
        );

        const response = yield* safe
          ? handled
          : Effect.uninterruptible(handled);

        if (response.status === 415) {
          return yield* unsupportedMediaType(request);
        }

        return response;
      }).pipe(Effect.catchCause(toApiFailure));
  })
);

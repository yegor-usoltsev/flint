import { Effect } from "effect";

import { Config } from "~/server/config";
import { Db, sql } from "~/server/db/db";
import { hashToken, newSecret } from "~/server/secrets";

const legacyCookie = "flint_session";

const isSecure = Effect.map(Config, (config) =>
  config.appUrl.startsWith("https:")
);

export const hostCookie = (name: string) =>
  Effect.map(isSecure, (secure) => (secure ? `__Host-${name}` : name));

export const readCookie = (request: Request, name: string) =>
  new Bun.CookieMap(request.headers.get("cookie") ?? "").get(name);

export const serializeCookie = (
  name: string,
  value: string,
  options: { maxAge: number; path: string }
) =>
  Effect.map(isSecure, (secure) =>
    new Bun.Cookie(name, value, {
      httpOnly: true,
      sameSite: "lax",
      secure,
      ...options,
    }).serialize()
  );

export const createSession = Effect.fn("createSession")(function* (
  userId: string
) {
  const config = yield* Config;
  const db = yield* Db;
  const token = newSecret();

  yield* db`delete from sessions where expires_at < now()`;
  yield* db`
    insert into sessions (token_hash, user_id, expires_at)
    values (
      ${hashToken(token)},
      ${userId},
      now() + make_interval(days => ${config.sessionLifetimeDays})
    )
  `;

  return yield* serializeCookie(yield* hostCookie(legacyCookie), token, {
    maxAge: config.sessionLifetimeDays * 24 * 60 * 60,
    path: "/",
  });
});

export const clearLegacySession = Effect.flatMap(isSecure, (secure) =>
  secure
    ? Effect.map(
        serializeCookie(legacyCookie, "", { maxAge: 0, path: "/" }),
        (cookie) => [cookie]
      )
    : Effect.succeed<string[]>([])
);

export const deleteSession = Effect.fn("deleteSession")(function* (
  request: Request
) {
  const db = yield* Db;
  const secure = yield* isSecure;
  const current = yield* hostCookie(legacyCookie);

  const sessionIds = [
    readCookie(request, current),
    secure ? readCookie(request, legacyCookie) : null,
  ].flatMap((token) => (token === null ? [] : [hashToken(token)]));

  yield* db`
    delete from sessions where token_hash = any(${sql.array(sessionIds, "text")})
  `;

  return {
    cookies: [
      yield* serializeCookie(current, "", { maxAge: 0, path: "/" }),
      ...(yield* clearLegacySession),
    ],
    sessionIds,
  };
});

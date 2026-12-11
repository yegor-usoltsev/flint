import { createHash, timingSafeEqual } from "node:crypto";

import { Effect } from "effect";

import {
  clearLegacySession,
  createSession,
  deleteSession,
  hostCookie,
  readCookie,
  serializeCookie,
} from "~/server/auth/sessions";
import { signIn } from "~/server/auth/users";
import { Config } from "~/server/config";
import { errorResponse, isSameOrigin } from "~/server/http/plain";
import { fetchGiteaProfile } from "~/server/integrations/gitea-oauth";
import { Realtime } from "~/server/realtime/hub";
import type { ServerServices } from "~/server/runtime";
import { newSecret } from "~/server/secrets";
import { startServerRuntime } from "~/server/server-runtime";

const attemptCookie = hostCookie("flint_oauth");

const redirect = (location: string, cookies: readonly string[]) => {
  const headers = new Headers({
    "Cache-Control": "no-store",
    Location: location,
  });

  for (const cookie of cookies) {
    headers.append("Set-Cookie", cookie);
  }

  return new Response(null, { headers, status: 302 });
};

const sameSecret = (left: string, right: string) => {
  const [a, b] = [Buffer.from(left), Buffer.from(right)];

  return a.length === b.length && timingSafeEqual(a, b);
};

const safeReturnTo = (appUrl: string, value: string | null | undefined) => {
  if (value === null || value === undefined || !/^\/(?![/\\])/u.test(value)) {
    return "/";
  }

  const appOrigin = new URL(appUrl).origin;
  const url = new URL(value, appOrigin);

  return url.origin === appOrigin ? url.pathname + url.search + url.hash : "/";
};

const redirectUri = (appUrl: string) =>
  new URL("/api/auth/callback", appUrl).href;

const respond = async (
  effect: Effect.Effect<Response, never, ServerServices>
) => {
  const runtime = await startServerRuntime();

  return await runtime.runPromise(effect);
};

export const startLogin = async ({ request }: { request: Request }) =>
  await respond(
    Effect.gen(function* () {
      const config = yield* Config;

      const returnTo = safeReturnTo(
        config.appUrl,
        new URL(request.url).searchParams.get("returnTo")
      );

      const state = newSecret();
      const verifier = newSecret();

      const authorize = new URL(
        "/login/oauth/authorize",
        config.gitea.publicUrl
      );

      authorize.search = new URLSearchParams({
        client_id: config.gitea.clientId,
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
        code_challenge_method: "S256",
        redirect_uri: redirectUri(config.appUrl),
        response_type: "code",
        scope: "openid profile email",
        state,
      }).toString();

      return redirect(authorize.href, [
        yield* serializeCookie(
          yield* attemptCookie,
          `${state}.${verifier}.${Buffer.from(returnTo).toString("base64url")}`,
          { maxAge: 600, path: "/" }
        ),
      ]);
    })
  );

export const finishLogin = async ({ request }: { request: Request }) =>
  await respond(
    Effect.gen(function* () {
      const config = yield* Config;
      const attempt = yield* attemptCookie;

      const clearAttempt = yield* serializeCookie(attempt, "", {
        maxAge: 0,
        path: "/",
      });

      const params = new URL(request.url).searchParams;

      const [state, verifier, returnTo] =
        readCookie(request, attempt)?.split(".") ?? [];

      const code = params.get("code");
      const returnedState = params.get("state");

      const stateMatches =
        state !== undefined &&
        returnedState !== null &&
        sameSecret(state, returnedState);

      if (!stateMatches || verifier === undefined || code === null) {
        yield* Effect.logWarning("Gitea login failed", {
          err: `OAuth callback rejected: ${params.get("error") ?? "state mismatch"}`,
        });

        return redirect("/?error=login", [clearAttempt]);
      }

      const profile = yield* fetchGiteaProfile(
        code,
        verifier,
        redirectUri(config.appUrl)
      );

      const userId = yield* signIn(profile);

      return redirect(
        safeReturnTo(
          config.appUrl,
          Buffer.from(returnTo ?? "", "base64url").toString()
        ),
        [
          clearAttempt,
          ...(yield* clearLegacySession),
          yield* createSession(userId),
        ]
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("Gitea login failed", cause);

          return redirect("/?error=login", [
            yield* serializeCookie(yield* attemptCookie, "", {
              maxAge: 0,
              path: "/",
            }),
          ]);
        })
      )
    )
  );

export const logout = async ({ request }: { request: Request }) => {
  if (!isSameOrigin(request)) {
    return errorResponse(403, "forbidden", "Cross-site request rejected");
  }

  return await respond(
    Effect.gen(function* () {
      const { cookies, sessionIds } = yield* deleteSession(request);

      yield* Realtime.closeSessions(sessionIds);

      const headers = new Headers({ "Cache-Control": "no-store" });

      for (const cookie of cookies) {
        headers.append("Set-Cookie", cookie);
      }

      return new Response(null, { headers, status: 204 });
    }).pipe(Effect.orDie)
  );
};

import { Effect, Schema } from "effect";
import { HttpClientRequest } from "effect/http";

import type { GiteaProfile } from "~/server/auth/users";
import { Config } from "~/server/config";
import { requireOk, sendJson, UpstreamError } from "~/server/integrations/http";

const TokenSchema = Schema.Struct({
  access_token: Schema.NonEmptyString,
});

const UserinfoSchema = Schema.Struct({
  email: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  picture: Schema.optionalKey(Schema.String),
  preferred_username: Schema.NonEmptyString,
  sub: Schema.NonEmptyString,
});

const unexpected = (what: string) => (cause: Schema.SchemaError) =>
  new UpstreamError({
    cause,
    message: `Gitea returned an unexpected ${what}`,
    status: 200,
  });

const decodeToken = Schema.decodeUnknownEffect(TokenSchema);
const decodeUserinfo = Schema.decodeUnknownEffect(UserinfoSchema);

export const fetchGiteaProfile = Effect.fn("fetchGiteaProfile")(function* (
  code: string,
  verifier: string,
  redirectUri: string
) {
  const config = yield* Config;

  const exchange = HttpClientRequest.post(
    new URL("/login/oauth/access_token", config.gitea.url)
  ).pipe(
    HttpClientRequest.acceptJson,
    HttpClientRequest.bodyUrlParams({
      client_id: config.gitea.clientId,
      client_secret: config.gitea.clientSecret,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
    })
  );

  const token = yield* sendJson("Gitea", exchange, "10 seconds").pipe(
    Effect.flatMap((response) => requireOk("Gitea", response)),
    Effect.flatMap((body) =>
      decodeToken(body).pipe(Effect.mapError(unexpected("token")))
    )
  );

  const userinfo = yield* sendJson(
    "Gitea",
    HttpClientRequest.get(
      new URL("/login/oauth/userinfo", config.gitea.url)
    ).pipe(HttpClientRequest.bearerToken(token.access_token)),
    "10 seconds"
  ).pipe(
    Effect.flatMap((response) => requireOk("Gitea", response)),
    Effect.flatMap((body) =>
      decodeUserinfo(body).pipe(Effect.mapError(unexpected("userinfo")))
    )
  );

  const giteaOrigin = new URL(config.gitea.url).origin;
  const publicOrigin = new URL(config.gitea.publicUrl).origin;
  const picture = userinfo.picture ?? "";

  return {
    avatarUrl: picture.startsWith(`${giteaOrigin}/`)
      ? publicOrigin + picture.slice(giteaOrigin.length)
      : picture,
    email: userinfo.email ?? "",
    giteaId: userinfo.sub,
    name: userinfo.name ?? "",
    username: userinfo.preferred_username,
  } satisfies GiteaProfile;
});

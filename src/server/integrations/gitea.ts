import { Effect, Option, Schema } from "effect";
import { HttpClientRequest } from "effect/http";

import { BadGateway } from "~/contract/errors";
import { Config } from "~/server/config";
import { sendJson } from "~/server/integrations/http";

const GiteaUserSchema = Schema.Struct({
  id: Schema.Number,
  login: Schema.String,
});

const decodeGiteaUser = Schema.decodeUnknownOption(GiteaUserSchema);

const hiddenStatuses = new Set([401, 403, 404]);

const giteaDown = new BadGateway({
  code: "bad_gateway",
  message: "Gitea did not answer; try again later",
});

export const findGiteaUser = Effect.fn("findGiteaUser")(function* (
  username: string
) {
  const config = yield* Config;

  const request = HttpClientRequest.get(
    new URL(`/api/v1/users/${encodeURIComponent(username)}`, config.gitea.url)
  );

  const response = yield* sendJson("Gitea", request, "5 seconds").pipe(
    Effect.option
  );

  if (Option.isSome(response) && hiddenStatuses.has(response.value.status)) {
    return null;
  }

  const user = Option.flatMap(response, ({ body }) => decodeGiteaUser(body));

  if (Option.isNone(user)) {
    return yield* giteaDown;
  }

  return { giteaId: String(user.value.id), username: user.value.login };
});

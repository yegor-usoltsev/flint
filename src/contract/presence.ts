import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import { errors } from "~/contract/errors";
import { list, requiredKey, uuid } from "~/contract/schemas";

export const PresenceSchema = Schema.Struct({
  targetId: Schema.String,
  userIds: list(Schema.String),
});

export const UpdatePresenceSchema = Schema.Struct({
  tab: requiredKey("Tab", uuid("The tab id")),
  targetIds: requiredKey(
    "targetIds",
    Schema.Array(uuid("A target id")).pipe(
      Schema.check(
        Schema.isMaxLength(4, { message: "Show presence on at most 4 targets" })
      )
    )
  ),
});

const presencePath = "/workspaces/:slug/presence";

const slug = { slug: Schema.String };

export const PresenceApi = HttpApiGroup.make("presence").add(
  HttpApiEndpoint.get("list", presencePath, {
    error: errors.NotFound,
    params: slug,
    success: list(PresenceSchema),
  }),
  HttpApiEndpoint.post("update", presencePath, {
    error: [errors.NotFound, errors.RateLimited],
    params: slug,
    payload: UpdatePresenceSchema,
  })
);

export type Presence = typeof PresenceSchema.Type;

export type UpdatePresence = typeof UpdatePresenceSchema.Type;

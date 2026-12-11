import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import { list } from "~/contract/schemas";
import { WorkspaceSchema } from "~/contract/workspaces";

export const MeSchema = Schema.Struct({
  avatarUrl: Schema.String,
  displayName: Schema.String,
  email: Schema.String,
  giteaUrl: Schema.String,
  id: Schema.String,
  isInstanceAdmin: Schema.Boolean,
  jev: Schema.Boolean,
  semanticSearch: Schema.Boolean,
  trashDays: Schema.Number,
  username: Schema.String,
  workspaces: list(WorkspaceSchema),
});

export const MeApi = HttpApiGroup.make("me").add(
  HttpApiEndpoint.get("get", "/me", { success: MeSchema })
);

export type Me = typeof MeSchema.Type;

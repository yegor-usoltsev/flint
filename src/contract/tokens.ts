import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";

import { errors } from "~/contract/errors";
import {
  list,
  requiredKey,
  requiredText,
  TimestampSchema,
} from "~/contract/schemas";
import { WorkspaceRefSchema } from "~/contract/workspaces";

export const ApiTokenSchema = Schema.Struct({
  createdAt: TimestampSchema,
  id: Schema.String,
  lastUsedAt: Schema.NullOr(TimestampSchema),
  name: Schema.String,
  prefix: Schema.String,
  readOnly: Schema.Boolean,
  workspaces: Schema.NullOr(list(WorkspaceRefSchema)),
});

export const CreatedApiTokenSchema = Schema.Struct({
  ...ApiTokenSchema.fields,
  token: Schema.String,
});

const WorkspaceSlugSchema = requiredText("A workspace", 100);

export const CreateTokenSchema = Schema.Struct({
  name: requiredKey("Name", requiredText("Name", 100)),
  readOnly: Schema.optionalKey(
    Schema.Boolean.annotate({ message: "readOnly must be true or false" })
  ),
  workspace: Schema.optionalKey(WorkspaceSlugSchema),
  workspaces: Schema.optionalKey(
    Schema.Array(WorkspaceSlugSchema).pipe(
      Schema.check(
        Schema.isMinLength(1, { message: "Pick at least one workspace" }),
        Schema.isMaxLength(100, { message: "Pick at most 100 workspaces" })
      )
    )
  ),
});

export const TokensApi = HttpApiGroup.make("tokens").add(
  HttpApiEndpoint.get("list", "/me/tokens", { success: list(ApiTokenSchema) }),
  HttpApiEndpoint.post("create", "/me/tokens", {
    error: errors.NotFound,
    payload: CreateTokenSchema,
    success: CreatedApiTokenSchema.pipe(HttpApiSchema.status(201)),
  }),
  HttpApiEndpoint.delete("revoke", "/me/tokens/:tokenId", {
    error: errors.NotFound,
    params: { tokenId: Schema.String },
  })
);

export type ApiToken = typeof ApiTokenSchema.Type;

export type CreatedApiToken = typeof CreatedApiTokenSchema.Type;

export type CreateToken = typeof CreateTokenSchema.Type;

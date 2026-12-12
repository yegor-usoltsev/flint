import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";

import { errors } from "~/contract/errors";
import {
  list,
  normalizedText,
  requiredKey,
  RoleSchema,
  TimestampSchema,
} from "~/contract/schemas";

export const MemberSchema = Schema.Struct({
  avatarUrl: Schema.String,
  displayName: Schema.String,
  joinedAt: TimestampSchema,
  pending: Schema.Boolean,
  role: RoleSchema,
  userId: Schema.NullOr(Schema.String),
  username: Schema.String,
});

const MemberRoleSchema = RoleSchema.annotate({
  message: "Role must be admin or member",
});

export const giteaUsernamePattern =
  /^[\dA-Za-z](?:[\dA-Za-z]|[-._](?=[\dA-Za-z])){0,39}$/u;

const UsernameSchema = normalizedText(
  "Enter a Gitea username",
  (name) => name.trim().replace(/^@/u, ""),
  Schema.isPattern(giteaUsernamePattern, {
    message: "Enter a Gitea username",
  })
);

export const AddMemberSchema = Schema.Struct({
  role: Schema.optionalKey(MemberRoleSchema),
  username: requiredKey("Gitea username", UsernameSchema),
});

export const UpdateMemberSchema = Schema.Struct({
  role: requiredKey("Role", MemberRoleSchema),
});

const slug = { slug: Schema.String };

const membersPath = "/workspaces/:slug/members";

const member = { slug: Schema.String, username: Schema.String };

export const MembersApi = HttpApiGroup.make("members").add(
  HttpApiEndpoint.get("list", membersPath, {
    error: errors.NotFound,
    params: slug,
    success: list(MemberSchema),
  }),
  HttpApiEndpoint.post("add", membersPath, {
    error: [errors.NotFound, errors.Conflict, errors.BadGateway],
    params: slug,
    payload: AddMemberSchema,
    success: MemberSchema.pipe(HttpApiSchema.status(201)),
  }),
  HttpApiEndpoint.patch("update", `${membersPath}/:username`, {
    error: [errors.NotFound, errors.Conflict],
    params: member,
    payload: UpdateMemberSchema,
    success: MemberSchema,
  }),
  HttpApiEndpoint.delete("remove", `${membersPath}/:username`, {
    error: [errors.NotFound, errors.Conflict],
    params: member,
  })
);

export type Member = typeof MemberSchema.Type;

export type AddMember = typeof AddMemberSchema.Type;

export type UpdateMember = typeof UpdateMemberSchema.Type;

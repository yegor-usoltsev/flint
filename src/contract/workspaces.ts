import { Schema, SchemaTransformation } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";

import { UploadPayloadSchema } from "~/contract/attachments";
import { errors } from "~/contract/errors";
import {
  ColorSchema,
  list,
  requiredKey,
  requiredText,
  RoleSchema,
} from "~/contract/schemas";
import { reservedSlugs } from "~/lib/workspace";

export const WorkspaceRefSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  slug: Schema.String,
});

export const WorkspaceSchema = Schema.Struct({
  color: ColorSchema,
  id: Schema.String,
  logoUrl: Schema.NullOr(Schema.String),
  name: Schema.String,
  role: RoleSchema,
  slug: Schema.String,
});

const WorkspaceNameSchema = requiredText("Name", 60);

export const SlugSchema = Schema.String.annotate({
  message: "Slug must be text",
}).pipe(
  Schema.decodeTo(Schema.String, SchemaTransformation.trim()),
  Schema.decodeTo(Schema.String, SchemaTransformation.toLowerCase()),
  Schema.check(
    Schema.isPattern(/^\s*[a-z0-9]+(?:-[a-z0-9]+)*\s*$/iu, {
      message: "Slug must be lowercase letters, digits and single dashes",
    }),
    Schema.isMaxLength(40, { message: "Slug must be at most 40 characters" }),
    Schema.makeFilter(
      (slug: string) => !reservedSlugs.has(slug.trim().toLowerCase()),
      {
        message: "This slug is reserved",
      }
    )
  )
);

export const CreateWorkspaceSchema = Schema.Struct({
  color: Schema.optionalKey(ColorSchema),
  demo: Schema.optionalKey(
    Schema.Boolean.annotate({ message: "demo must be true or false" })
  ),
  name: requiredKey("Name", WorkspaceNameSchema),
  slug: requiredKey("Slug", SlugSchema),
});

export const UpdateWorkspaceSchema = Schema.Struct({
  color: Schema.optionalKey(ColorSchema),
  name: Schema.optionalKey(WorkspaceNameSchema),
  slug: Schema.optionalKey(SlugSchema),
});

const slug = { slug: Schema.String };

const workspacePath = "/workspaces/:slug";

export const WorkspacesApi = HttpApiGroup.make("workspaces").add(
  HttpApiEndpoint.get("list", "/workspaces", {
    success: list(WorkspaceSchema),
  }),
  HttpApiEndpoint.post("create", "/workspaces", {
    error: [errors.NotFound, errors.Conflict],
    payload: CreateWorkspaceSchema,
    success: WorkspaceSchema.pipe(HttpApiSchema.status(201)),
  }),
  HttpApiEndpoint.get("get", workspacePath, {
    error: errors.NotFound,
    params: slug,
    success: WorkspaceSchema,
  }),
  HttpApiEndpoint.patch("update", workspacePath, {
    error: [errors.NotFound, errors.Conflict],
    params: slug,
    payload: UpdateWorkspaceSchema,
    success: WorkspaceSchema,
  }),
  HttpApiEndpoint.delete("delete", workspacePath, {
    error: errors.NotFound,
    params: slug,
  }),
  HttpApiEndpoint.put("setLogo", `${workspacePath}/logo`, {
    error: [
      errors.NotFound,
      errors.Conflict,
      errors.TooLarge,
      errors.LengthRequired,
      errors.RateLimited,
    ],
    params: slug,
    payload: UploadPayloadSchema,
    success: WorkspaceSchema,
  }),
  HttpApiEndpoint.delete("removeLogo", `${workspacePath}/logo`, {
    error: errors.NotFound,
    params: slug,
    success: WorkspaceSchema,
  })
);

export type WorkspaceRef = typeof WorkspaceRefSchema.Type;

export type Workspace = typeof WorkspaceSchema.Type;

export type CreateWorkspace = typeof CreateWorkspaceSchema.Type;

export type UpdateWorkspace = typeof UpdateWorkspaceSchema.Type;

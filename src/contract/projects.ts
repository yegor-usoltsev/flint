import { Schema, SchemaTransformation } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";

import { errors } from "~/contract/errors";
import {
  booleanParam,
  ColorSchema,
  list,
  requiredKey,
  requiredText,
  StatusCategorySchema,
  TimestampSchema,
} from "~/contract/schemas";
import { projectIcons } from "~/lib/project-icons";

export const ProjectIconSchema = Schema.Literals(projectIcons).annotate({
  message: "Pick one of the listed icons",
});

export const StatusSchema = Schema.Struct({
  category: StatusCategorySchema,
  color: ColorSchema,
  id: Schema.String,
  name: Schema.String,
  position: Schema.Number,
});

const projectFields = {
  color: ColorSchema,
  icon: ProjectIconSchema,
  id: Schema.String,
  key: Schema.String,
  name: Schema.String,
  workspaceSlug: Schema.String,
};

export const ProjectSchema = Schema.Struct(projectFields);

export const ProjectSummarySchema = Schema.Struct({
  ...projectFields,
  createdAt: TimestampSchema,
  openIssues: Schema.optionalKey(Schema.Number),
});

export const ProjectDetailSchema = Schema.Struct({
  ...projectFields,
  statuses: list(StatusSchema),
});

const ProjectNameSchema = requiredText("Name", 60);

export const ProjectKeySchema = Schema.String.annotate({
  message: "Key must be text",
}).pipe(
  Schema.decodeTo(Schema.String, SchemaTransformation.trim()),
  Schema.decodeTo(Schema.String, SchemaTransformation.toUpperCase()),
  Schema.check(
    Schema.isPattern(/^\s*[A-Z][A-Z0-9]{1,4}\s*$/iu, {
      message: "Key must be 2-5 letters or digits, starting with a letter",
    })
  )
);

export const CreateProjectSchema = Schema.Struct({
  color: requiredKey("Color", ColorSchema),
  icon: Schema.optionalKey(ProjectIconSchema),
  key: requiredKey("Key", ProjectKeySchema),
  name: requiredKey("Name", ProjectNameSchema),
});

export const UpdateProjectSchema = Schema.Struct({
  after: Schema.optionalKey(
    Schema.NullOr(Schema.String).annotate({
      message: "after must be a project key or null",
    })
  ),
  color: Schema.optionalKey(ColorSchema),
  icon: Schema.optionalKey(ProjectIconSchema),
  name: Schema.optionalKey(ProjectNameSchema),
});

const projectPath = "/projects/:key";

const key = { key: Schema.String };

const slug = { slug: Schema.String };

export const ProjectsApi = HttpApiGroup.make("projects").add(
  HttpApiEndpoint.get("list", "/workspaces/:slug/projects", {
    error: errors.NotFound,
    params: slug,
    query: { counts: Schema.optional(booleanParam("counts")) },
    success: list(ProjectSummarySchema),
  }),
  HttpApiEndpoint.post("create", "/workspaces/:slug/projects", {
    error: [errors.NotFound, errors.Conflict],
    params: slug,
    payload: CreateProjectSchema,
    success: ProjectDetailSchema.pipe(HttpApiSchema.status(201)),
  }),
  HttpApiEndpoint.get("get", projectPath, {
    error: errors.NotFound,
    params: key,
    success: ProjectDetailSchema,
  }),
  HttpApiEndpoint.patch("update", projectPath, {
    error: errors.NotFound,
    params: key,
    payload: UpdateProjectSchema,
    success: ProjectDetailSchema,
  }),
  HttpApiEndpoint.delete("delete", projectPath, {
    error: errors.NotFound,
    params: key,
  })
);

export type Status = typeof StatusSchema.Type;

export type Project = typeof ProjectSchema.Type;

export type ProjectSummary = typeof ProjectSummarySchema.Type;

export type ProjectDetail = typeof ProjectDetailSchema.Type;

export type CreateProject = typeof CreateProjectSchema.Type;

export type UpdateProject = typeof UpdateProjectSchema.Type;

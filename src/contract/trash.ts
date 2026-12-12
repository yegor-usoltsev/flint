import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import { errors } from "~/contract/errors";
import { list, TimestampSchema, UserRefSchema } from "~/contract/schemas";
import { WikiNodeKindSchema } from "~/contract/wiki";

const trashedFields = {
  deletedAt: TimestampSchema,
  deletedBy: Schema.NullOr(UserRefSchema),
  id: Schema.String,
  purgeAt: TimestampSchema,
  title: Schema.String,
};

export const TrashedIssueSchema = Schema.Struct({
  ...trashedFields,
  key: Schema.String,
  projectId: Schema.String,
});

export const TrashedPageSchema = Schema.Struct({
  ...trashedFields,
  descendants: Schema.Number,
  kind: WikiNodeKindSchema,
  path: Schema.String,
});

export const TrashSchema = Schema.Struct({
  issues: list(TrashedIssueSchema),
  pages: list(TrashedPageSchema),
});

export const TrashApi = HttpApiGroup.make("trash").add(
  HttpApiEndpoint.get("list", "/workspaces/:slug/trash", {
    error: errors.NotFound,
    params: { slug: Schema.String },
    success: TrashSchema,
  }),
  HttpApiEndpoint.delete("purgeIssue", "/trash/issues/:issueKey", {
    error: [errors.NotFound, errors.Conflict],
    params: { issueKey: Schema.String },
  }),
  HttpApiEndpoint.delete("purgePage", "/trash/wiki/:pageId", {
    error: errors.NotFound,
    params: { pageId: Schema.String },
  })
);

export type TrashedIssue = typeof TrashedIssueSchema.Type;

export type TrashedPage = typeof TrashedPageSchema.Type;

export type Trash = typeof TrashSchema.Type;

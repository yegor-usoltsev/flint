import { Schema, SchemaTransformation } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import { errors } from "~/contract/errors";
import { SortKeySchema } from "~/contract/issues";
import {
  list,
  requiredKey,
  requiredText,
  TimestampSchema,
  UserRefSchema,
  uuid,
} from "~/contract/schemas";

export const maxWikiBody = 500_000;

export const maxWikiPath = 200;

export const WikiNodeKindSchema = Schema.Literals(["folder", "page"]).annotate({
  message: "kind must be folder or page",
});

const summaryFields = {
  id: Schema.String,
  kind: WikiNodeKindSchema,
  path: Schema.String,
  revision: Schema.Number,
  sortKey: Schema.String,
  title: Schema.String,
  updatedAt: TimestampSchema,
  updatedBy: UserRefSchema,
};

export const WikiPageSummarySchema = Schema.Struct(summaryFields);

export const WikiPageSchema = Schema.Struct({
  ...summaryFields,
  body: Schema.String,
  createdAt: TimestampSchema,
  workspaceSlug: Schema.String,
});

const revisionFields = {
  author: UserRefSchema,
  createdAt: TimestampSchema,
  revision: Schema.Number,
  title: Schema.String,
  updatedAt: TimestampSchema,
  viaApi: Schema.Boolean,
};

export const WikiRevisionSummarySchema = Schema.Struct(revisionFields);

export const WikiRevisionSchema = Schema.Struct({
  ...revisionFields,
  body: Schema.String,
});

export const WikiPathSchema = Schema.String.annotate({
  message: "Path must be text",
}).pipe(
  Schema.decodeTo(Schema.String, SchemaTransformation.toLowerCase()),
  Schema.check(
    Schema.isMaxLength(maxWikiPath, {
      message: `Path must be at most ${maxWikiPath} characters`,
    }),
    Schema.isPattern(/^[a-z0-9][\w.-]*(?:\/[a-z0-9][\w.-]*)*$/iu, {
      message:
        "Path must be segments of letters, digits, '.', '_' or '-' separated by '/'",
    })
  )
);

const WikiTitleSchema = requiredText("Title", 200);

const BaseRevisionSchema = Schema.Number.pipe(
  Schema.check(
    Schema.isInt({ message: "baseRevision must be a whole number" }),
    Schema.isGreaterThanOrEqualTo(0, {
      message: "baseRevision must be at least 0",
    })
  )
);

const BodySchema = Schema.String.annotate({
  message: "Body must be text",
}).pipe(
  Schema.check(
    Schema.isMaxLength(maxWikiBody, { message: "Wiki page is too long" })
  )
);

export const PutPageSchema = Schema.Struct({
  baseRevision: Schema.optionalKey(BaseRevisionSchema),
  body: Schema.optionalKey(BodySchema),
  id: Schema.optionalKey(uuid("The page id")),
  kind: Schema.optionalKey(WikiNodeKindSchema),
  sortKey: Schema.optionalKey(SortKeySchema),
  title: Schema.optionalKey(WikiTitleSchema),
});

export const PatchPageSchema = Schema.Struct({
  append: Schema.optionalKey(
    BodySchema.pipe(
      Schema.check(Schema.isNonEmpty({ message: "Nothing to append" }))
    )
  ),
  baseRevision: Schema.optionalKey(BaseRevisionSchema),
  id: Schema.optionalKey(uuid("The page id")),
  title: Schema.optionalKey(WikiTitleSchema),
});

export const MovePageSchema = Schema.Struct({
  path: requiredKey("Path", WikiPathSchema),
  sortKey: Schema.optionalKey(SortKeySchema),
});

const RevisionParamSchema = Schema.String.pipe(
  Schema.check(
    Schema.isPattern(/^\d+$/u, { message: "Revision must be a number" })
  ),
  Schema.decodeTo(Schema.Number, SchemaTransformation.numberFromString)
);

const pagePath = "/workspaces/:slug/wiki/:path";

const pathParams = { path: Schema.String, slug: Schema.String };

const byId = { pageId: Schema.String };

const revision = { pageId: Schema.String, revision: RevisionParamSchema };

export const WikiApi = HttpApiGroup.make("wiki").add(
  HttpApiEndpoint.get("list", "/workspaces/:slug/wiki", {
    error: errors.NotFound,
    params: { slug: Schema.String },
    query: { prefix: Schema.optional(Schema.String) },
    success: list(WikiPageSummarySchema),
  }),
  HttpApiEndpoint.get("get", pagePath, {
    error: errors.NotFound,
    params: pathParams,
    success: WikiPageSchema,
  }),
  HttpApiEndpoint.put("put", pagePath, {
    error: [errors.NotFound, errors.Conflict],
    params: pathParams,
    payload: PutPageSchema,
    success: WikiPageSchema,
  }),
  HttpApiEndpoint.patch("patch", pagePath, {
    error: [errors.NotFound, errors.Conflict],
    params: pathParams,
    payload: PatchPageSchema,
    success: WikiPageSchema,
  }),
  HttpApiEndpoint.delete("delete", pagePath, {
    error: errors.NotFound,
    params: pathParams,
  }),
  HttpApiEndpoint.get("getById", "/wiki/:pageId", {
    error: errors.NotFound,
    params: byId,
    success: WikiPageSchema,
  }),
  HttpApiEndpoint.delete("deleteById", "/wiki/:pageId", {
    error: errors.NotFound,
    params: byId,
  }),
  HttpApiEndpoint.post("move", "/wiki/:pageId/move", {
    error: [errors.NotFound, errors.Conflict],
    params: byId,
    payload: MovePageSchema,
    success: WikiPageSchema,
  }),
  HttpApiEndpoint.post("restore", "/wiki/:pageId/restore", {
    error: errors.NotFound,
    params: byId,
    success: WikiPageSchema,
  }),
  HttpApiEndpoint.get("revisions", "/wiki/:pageId/revisions", {
    error: errors.NotFound,
    params: byId,
    success: list(WikiRevisionSummarySchema),
  }),
  HttpApiEndpoint.get("revision", "/wiki/:pageId/revisions/:revision", {
    error: errors.NotFound,
    params: revision,
    success: WikiRevisionSchema,
  }),
  HttpApiEndpoint.post(
    "restoreRevision",
    "/wiki/:pageId/revisions/:revision/restore",
    {
      error: errors.NotFound,
      params: revision,
      success: WikiPageSchema,
    }
  )
);

export type WikiNodeKind = typeof WikiNodeKindSchema.Type;

export type WikiPageSummary = typeof WikiPageSummarySchema.Type;

export type WikiPage = typeof WikiPageSchema.Type;

export type WikiRevisionSummary = typeof WikiRevisionSummarySchema.Type;

export type WikiRevision = typeof WikiRevisionSchema.Type;

export type PutPage = typeof PutPageSchema.Type;

export type PatchPage = typeof PatchPageSchema.Type;

export type MovePage = typeof MovePageSchema.Type;

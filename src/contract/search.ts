import { Schema, SchemaTransformation } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import { errors } from "~/contract/errors";
import { IssueSummarySchema } from "~/contract/issues";
import { list, TimestampSchema, wholeNumberParam } from "~/contract/schemas";

export const IssueHitSchema = Schema.Struct({
  ...IssueSummarySchema.fields,
  score: Schema.Number,
});

export const WikiPageHitSchema = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  score: Schema.Number,
  title: Schema.String,
  updatedAt: TimestampSchema,
});

export const SearchResultsSchema = Schema.Struct({
  issues: list(IssueHitSchema),
  pages: list(WikiPageHitSchema),
  semantic: Schema.Boolean,
});

export const SearchQuerySchema = Schema.Struct({
  limit: Schema.optional(wholeNumberParam("limit", 50, 1)),
  mode: Schema.optional(
    Schema.Literals(["fts", "hybrid"]).annotate({
      message: "mode must be fts or hybrid",
    })
  ),
  q: Schema.String.annotate({ message: "Enter something to search for" }).pipe(
    Schema.decodeTo(Schema.String, SchemaTransformation.trim()),
    Schema.check(
      Schema.isNonEmpty({ message: "Enter something to search for" }),
      Schema.isMaxLength(200, {
        message: "The search text must be at most 200 characters",
      })
    )
  ),
  type: Schema.optional(
    Schema.Literals(["all", "issues", "wiki"]).annotate({
      message: "type must be all, issues or wiki",
    })
  ),
});

export const SearchApi = HttpApiGroup.make("search").add(
  HttpApiEndpoint.get("search", "/workspaces/:slug/search", {
    error: errors.NotFound,
    params: { slug: Schema.String },
    query: SearchQuerySchema,
    success: SearchResultsSchema,
  })
);

export type IssueHit = typeof IssueHitSchema.Type;

export type WikiPageHit = typeof WikiPageHitSchema.Type;

export type SearchResults = typeof SearchResultsSchema.Type;

export type SearchQuery = typeof SearchQuerySchema.Type;

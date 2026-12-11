import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";

import { errors } from "~/contract/errors";
import { IssueFieldSchema, IssueSummarySchema } from "~/contract/issues";
import { list } from "~/contract/schemas";
import { WikiPageSummarySchema } from "~/contract/wiki";

export const RealtimeEntitySchema = Schema.Literals([
  "attachment",
  "comment",
  "issue",
  "label",
  "member",
  "presence",
  "project",
  "wiki",
  "workspace",
]);

export type RealtimeEntity = typeof RealtimeEntitySchema.Type;

export const RealtimeEventSchema = Schema.Struct({
  actorId: Schema.optionalKey(Schema.String),
  entity: RealtimeEntitySchema,
  fields: Schema.optionalKey(list(IssueFieldSchema)),
  id: Schema.String,
  issue: Schema.optionalKey(IssueSummarySchema),
  issueId: Schema.optionalKey(Schema.String),
  page: Schema.optionalKey(WikiPageSummarySchema),
  pageId: Schema.optionalKey(Schema.String),
  projectId: Schema.NullOr(Schema.String),
  userIds: Schema.optionalKey(list(Schema.String)),
});

export type RealtimeEvent = typeof RealtimeEventSchema.Type;

export const RealtimeApi = HttpApiGroup.make("realtime").add(
  HttpApiEndpoint.get("stream", "/workspaces/:slug/stream", {
    error: [errors.NotFound, errors.RateLimited, errors.Unavailable],
    params: { slug: Schema.String },
    query: { userId: Schema.optional(Schema.String) },
    success: HttpApiSchema.StreamUint8Array({
      contentType: "text/event-stream",
    }),
  })
);

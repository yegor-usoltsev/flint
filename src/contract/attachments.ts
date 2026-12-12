import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";

import { errors } from "~/contract/errors";
import { list, TimestampSchema, UserRefSchema } from "~/contract/schemas";

export const AttachmentSchema = Schema.Struct({
  contentType: Schema.String,
  createdAt: TimestampSchema,
  filename: Schema.String,
  id: Schema.String,
  issueId: Schema.NullOr(Schema.String),
  pageId: Schema.NullOr(Schema.String),
  size: Schema.Number,
  uploader: UserRefSchema,
  url: Schema.String,
});

export type Attachment = typeof AttachmentSchema.Type;

export const UploadPayloadSchema = Schema.Unknown.pipe(
  HttpApiSchema.asMultipartStream()
);

const uploadErrors = [
  errors.NotFound,
  errors.Conflict,
  errors.TooLarge,
  errors.LengthRequired,
  errors.RateLimited,
  errors.Unavailable,
];

const created = AttachmentSchema.pipe(HttpApiSchema.status(201));

const issueAttachments = "/issues/:issueKey/attachments";

const pageAttachments = "/wiki/:pageId/attachments";

export const AttachmentsApi = HttpApiGroup.make("attachments").add(
  HttpApiEndpoint.get("listIssue", issueAttachments, {
    error: errors.NotFound,
    params: { issueKey: Schema.String },
    success: list(AttachmentSchema),
  }),
  HttpApiEndpoint.post("uploadIssue", issueAttachments, {
    error: uploadErrors,
    params: { issueKey: Schema.String },
    payload: UploadPayloadSchema,
    success: created,
  }),
  HttpApiEndpoint.get("listPage", pageAttachments, {
    error: errors.NotFound,
    params: { pageId: Schema.String },
    success: list(AttachmentSchema),
  }),
  HttpApiEndpoint.post("uploadPage", pageAttachments, {
    error: uploadErrors,
    params: { pageId: Schema.String },
    payload: UploadPayloadSchema,
    success: created,
  }),
  HttpApiEndpoint.post("uploadProject", "/projects/:key/attachments", {
    error: uploadErrors,
    params: { key: Schema.String },
    payload: UploadPayloadSchema,
    success: created,
  }),
  HttpApiEndpoint.delete("delete", "/attachments/:attachmentId", {
    error: [errors.NotFound, errors.Forbidden],
    params: { attachmentId: Schema.String },
  })
);

import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";

import { errors } from "~/contract/errors";
import {
  list,
  requiredKey,
  TimestampSchema,
  UserRefSchema,
  uuid,
} from "~/contract/schemas";

export const CommentSchema = Schema.Struct({
  author: UserRefSchema,
  body: Schema.String,
  createdAt: TimestampSchema,
  editedAt: Schema.NullOr(TimestampSchema),
  id: Schema.String,
  issueId: Schema.String,
  version: Schema.Number,
  viaApi: Schema.Boolean,
});

const CommentBodySchema = Schema.String.annotate({
  message: "Comment must be text",
}).pipe(
  Schema.check(
    Schema.makeFilter((body: string) => body.trim() !== "", {
      message: "Comment is empty",
    }),
    Schema.isMaxLength(100_000, {
      message: "Comment must be at most 100,000 characters",
    })
  )
);

export const CreateCommentSchema = Schema.Struct({
  body: requiredKey("Comment", CommentBodySchema),
  id: Schema.optionalKey(uuid("The comment id")),
});

export const UpdateCommentSchema = Schema.Struct({
  body: requiredKey("Comment", CommentBodySchema),
  version: Schema.optionalKey(
    Schema.Number.pipe(
      Schema.check(
        Schema.isInt({ message: "version must be a whole number" }),
        Schema.isGreaterThanOrEqualTo(1, {
          message: "version must be at least 1",
        })
      )
    )
  ),
});

const commentPath = "/comments/:commentId";

const commentId = { commentId: Schema.String };

const issueComments = "/issues/:issueKey/comments";

export const CommentsApi = HttpApiGroup.make("comments").add(
  HttpApiEndpoint.get("list", issueComments, {
    error: errors.NotFound,
    params: { issueKey: Schema.String },
    success: list(CommentSchema),
  }),
  HttpApiEndpoint.post("create", issueComments, {
    error: [errors.NotFound, errors.Conflict],
    params: { issueKey: Schema.String },
    payload: CreateCommentSchema,
    success: CommentSchema.pipe(HttpApiSchema.status(201)),
  }),
  HttpApiEndpoint.get("get", commentPath, {
    error: errors.NotFound,
    params: commentId,
    success: CommentSchema,
  }),
  HttpApiEndpoint.patch("update", commentPath, {
    error: [errors.NotFound, errors.Conflict],
    params: commentId,
    payload: UpdateCommentSchema,
    success: CommentSchema,
  }),
  HttpApiEndpoint.delete("delete", commentPath, {
    error: [errors.NotFound, errors.Conflict],
    params: commentId,
  })
);

export type Comment = typeof CommentSchema.Type;

export type CreateComment = typeof CreateCommentSchema.Type;

export type UpdateComment = typeof UpdateCommentSchema.Type;

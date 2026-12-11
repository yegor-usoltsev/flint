import { Data, Effect, Schema } from "effect";

import { issueMessage } from "~/contract/errors";

const RepositorySchema = Schema.Struct({
  full_name: Schema.String,
  html_url: Schema.String,
});

export const CommitSchema = Schema.Struct({
  author: Schema.Struct({
    name: Schema.String,
    username: Schema.optionalKey(Schema.String),
  }),
  id: Schema.String,
  message: Schema.String,
  timestamp: Schema.String,
  url: Schema.String,
});

const nullish = <S extends Schema.Top>(schema: S) =>
  Schema.optionalKey(Schema.NullOr(schema));

export const PushSchema = Schema.Struct({
  after: Schema.String,
  before: Schema.optionalKey(Schema.String),
  commits: nullish(Schema.Array(CommitSchema)),
  head_commit: nullish(
    Schema.Struct({ id: Schema.String, timestamp: Schema.String })
  ),
  pusher: nullish(Schema.Struct({ login: Schema.String })),
  ref: Schema.String,
  repository: RepositorySchema,
  total_commits: Schema.optionalKey(Schema.Number),
});

export const RefSchema = Schema.Struct({
  ref: Schema.String,
  ref_type: Schema.String,
  repository: RepositorySchema,
  sender: nullish(Schema.Struct({ login: Schema.String })),
  sha: Schema.optionalKey(Schema.String),
});

export const PullRequestSchema = Schema.Struct({
  number: Schema.Number,
  pull_request: Schema.Struct({
    body: nullish(Schema.String),
    draft: Schema.optionalKey(Schema.Boolean),
    head: Schema.Struct({ ref: Schema.String, sha: Schema.String }),
    html_url: Schema.String,
    merged: Schema.optionalKey(Schema.Boolean),
    state: Schema.String,
    title: Schema.String,
    updated_at: Schema.String,
    user: Schema.Struct({ login: Schema.String }),
  }),
  repository: RepositorySchema,
});

export const StatusSchema = Schema.Struct({
  context: Schema.String,
  description: nullish(Schema.String),
  id: Schema.Number,
  repository: RepositorySchema,
  sha: Schema.String,
  state: Schema.Literals([
    "error",
    "failure",
    "pending",
    "skipped",
    "success",
    "warning",
  ]),
  target_url: nullish(Schema.String),
  updated_at: Schema.String,
});

export type Repository = typeof RepositorySchema.Type;

export class InvalidPayload extends Data.TaggedError("InvalidPayload")<{
  readonly message: string;
}> {}

export const parse =
  <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  (payload: string) =>
    Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(payload).pipe(
      Effect.mapError(
        (failure) =>
          new InvalidPayload({ message: issueMessage(failure.issue) })
      )
    );

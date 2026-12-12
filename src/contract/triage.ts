import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import { errors } from "~/contract/errors";
import {
  DescriptionSchema,
  IssueSchema,
  PrioritySchema,
  TitleSchema,
} from "~/contract/issues";
import { list } from "~/contract/schemas";

export const JevTriageSchema = Schema.Struct({
  issue: Schema.NullOr(IssueSchema),
  labelIds: list(Schema.String),
  priority: Schema.NullOr(PrioritySchema),
});

export const TriageSchema = Schema.Union([
  Schema.Struct({
    issueKey: Schema.String.pipe(
      Schema.check(
        Schema.isMaxLength(30, { message: "Enter an issue key such as ENG-12" })
      )
    ),
  }),
  Schema.Struct({
    description: Schema.optionalKey(DescriptionSchema),
    title: TitleSchema.annotateKey({
      messageMissingKey: "Pass issueKey, or a title and a description",
    }),
  }),
]);

export const TriageApi = HttpApiGroup.make("triage").add(
  HttpApiEndpoint.post("triage", "/projects/:key/triage", {
    error: [
      errors.NotFound,
      errors.Conflict,
      errors.BadGateway,
      errors.Unavailable,
    ],
    params: { key: Schema.String },
    payload: TriageSchema,
    success: JevTriageSchema,
  })
);

export type JevTriage = typeof JevTriageSchema.Type;

export type Triage = typeof TriageSchema.Type;

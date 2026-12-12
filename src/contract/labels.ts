import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";

import { errors } from "~/contract/errors";
import {
  booleanParam,
  ColorSchema,
  list,
  requiredKey,
  requiredText,
} from "~/contract/schemas";

const labelFields = {
  color: ColorSchema,
  id: Schema.String,
  name: Schema.String,
};

export const LabelSchema = Schema.Struct(labelFields);

export const LabelSummarySchema = Schema.Struct({
  ...labelFields,
  issueCount: Schema.optionalKey(Schema.Number),
});

const LabelNameSchema = requiredText("Name", 40);

export const CreateLabelSchema = Schema.Struct({
  color: requiredKey("Color", ColorSchema),
  name: requiredKey("Name", LabelNameSchema),
});

export const UpdateLabelSchema = Schema.Struct({
  after: Schema.optionalKey(
    Schema.NullOr(Schema.String).annotate({
      message: "after must be a label id or null",
    })
  ),
  color: Schema.optionalKey(ColorSchema),
  name: Schema.optionalKey(LabelNameSchema),
});

const labelPath = "/labels/:labelId";

const labelId = { labelId: Schema.String };

const labelsPath = "/workspaces/:slug/labels";

const slug = { slug: Schema.String };

export const LabelsApi = HttpApiGroup.make("labels").add(
  HttpApiEndpoint.get("list", labelsPath, {
    error: errors.NotFound,
    params: slug,
    query: { counts: Schema.optional(booleanParam("counts")) },
    success: list(LabelSummarySchema),
  }),
  HttpApiEndpoint.post("create", labelsPath, {
    error: [errors.NotFound, errors.Conflict],
    params: slug,
    payload: CreateLabelSchema,
    success: LabelSchema.pipe(HttpApiSchema.status(201)),
  }),
  HttpApiEndpoint.patch("update", labelPath, {
    error: [errors.NotFound, errors.Conflict],
    params: labelId,
    payload: UpdateLabelSchema,
    success: LabelSchema,
  }),
  HttpApiEndpoint.delete("delete", labelPath, {
    error: errors.NotFound,
    params: labelId,
  })
);

export type Label = typeof LabelSchema.Type;

export type LabelSummary = typeof LabelSummarySchema.Type;

export type CreateLabel = typeof CreateLabelSchema.Type;

export type UpdateLabel = typeof UpdateLabelSchema.Type;

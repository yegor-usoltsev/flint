import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";

import { errors } from "~/contract/errors";
import {
  list,
  normalizedText,
  requiredKey,
  TimestampSchema,
  trimmed,
  UserRefSchema,
} from "~/contract/schemas";

export const WebhookEventSchema = Schema.Literals([
  "comment.created",
  "issue.created",
  "issue.label_added",
  "issue.label_removed",
  "issue.status_changed",
]);

export const WebhookSchema = Schema.Struct({
  createdAt: TimestampSchema,
  createdBy: UserRefSchema,
  id: Schema.String,
  url: Schema.String,
  viaApi: Schema.Boolean,
});

export const CreatedWebhookSchema = Schema.Struct({
  ...WebhookSchema.fields,
  secret: Schema.String,
});

export const WebhookDeliverySchema = Schema.Struct({
  attempts: Schema.Number,
  createdAt: TimestampSchema,
  deliveredAt: Schema.NullOr(TimestampSchema),
  event: WebhookEventSchema,
  id: Schema.String,
  issueKey: Schema.String,
  nextAttemptAt: Schema.NullOr(TimestampSchema),
  result: Schema.NullOr(Schema.String),
});

const isPlainUrl = (value: string) => {
  if (!URL.canParse(value)) {
    return false;
  }

  const { password, protocol, username } = new URL(value);

  return (
    ["http:", "https:"].includes(protocol) && username === "" && password === ""
  );
};

const WebhookUrlSchema = normalizedText(
  "URL must be text",
  trimmed,
  Schema.isMaxLength(2000, { message: "URL must be at most 2000 characters" }),
  Schema.makeFilter(isPlainUrl, {
    message:
      "URL must look like https://example.com/hook, without a user name or password",
  })
);

export const CreateWebhookSchema = Schema.Struct({
  url: requiredKey("URL", WebhookUrlSchema),
});

const projectWebhooks = "/projects/:key/webhooks";

const webhookId = { webhookId: Schema.String };

export const WebhooksApi = HttpApiGroup.make("webhooks").add(
  HttpApiEndpoint.get("list", projectWebhooks, {
    error: errors.NotFound,
    params: { key: Schema.String },
    success: list(WebhookSchema),
  }),
  HttpApiEndpoint.post("create", projectWebhooks, {
    error: [errors.NotFound, errors.Conflict],
    params: { key: Schema.String },
    payload: CreateWebhookSchema,
    success: CreatedWebhookSchema.pipe(HttpApiSchema.status(201)),
  }),
  HttpApiEndpoint.delete("delete", "/webhooks/:webhookId", {
    error: errors.NotFound,
    params: webhookId,
  }),
  HttpApiEndpoint.get("deliveries", "/webhooks/:webhookId/deliveries", {
    error: errors.NotFound,
    params: webhookId,
    success: list(WebhookDeliverySchema),
  })
);

export type WebhookEvent = typeof WebhookEventSchema.Type;

export type Webhook = typeof WebhookSchema.Type;

export type CreatedWebhook = typeof CreatedWebhookSchema.Type;

export type WebhookDelivery = typeof WebhookDeliverySchema.Type;

export type CreateWebhook = typeof CreateWebhookSchema.Type;

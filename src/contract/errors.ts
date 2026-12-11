import { Predicate, Schema, SchemaIssue, SchemaTransformation } from "effect";
import { HttpApiSchema } from "effect/http-api";

const fields = { code: Schema.String, message: Schema.String };

export class InvalidRequest extends Schema.TaggedError<InvalidRequest>()(
  "InvalidRequest",
  fields
) {}

export class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  "Unauthorized",
  fields
) {}

export class Forbidden extends Schema.TaggedError<Forbidden>()(
  "Forbidden",
  fields
) {}

export class NotFound extends Schema.TaggedError<NotFound>()(
  "NotFound",
  fields
) {}

export class MethodNotAllowed extends Schema.TaggedError<MethodNotAllowed>()(
  "MethodNotAllowed",
  fields
) {}

export class Conflict extends Schema.TaggedError<Conflict>()("Conflict", {
  ...fields,
  current: Schema.optionalKey(Schema.Unknown),
}) {}

export class LengthRequired extends Schema.TaggedError<LengthRequired>()(
  "LengthRequired",
  fields
) {}

export class TooLarge extends Schema.TaggedError<TooLarge>()(
  "TooLarge",
  fields
) {}

export class UnsupportedMediaType extends Schema.TaggedError<UnsupportedMediaType>()(
  "UnsupportedMediaType",
  fields
) {}

export class RateLimited extends Schema.TaggedError<RateLimited>()(
  "RateLimited",
  fields
) {}

export class Internal extends Schema.TaggedError<Internal>()(
  "Internal",
  fields
) {}

export class BadGateway extends Schema.TaggedError<BadGateway>()(
  "BadGateway",
  fields
) {}

export class Unavailable extends Schema.TaggedError<Unavailable>()(
  "Unavailable",
  fields
) {}

export const EnvelopeSchema = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    current: Schema.optionalKey(Schema.Unknown),
    message: Schema.String,
  }),
});

export type Envelope = typeof EnvelopeSchema.Type;

interface ErrorFields {
  readonly _tag: string;
  readonly code: string;
  readonly current?: unknown;
  readonly message: string;
}

const onWire = <S extends Schema.Top & { readonly Encoded: ErrorFields }>(
  schema: S,
  tag: S["Encoded"]["_tag"],
  status: number
) =>
  EnvelopeSchema.pipe(
    Schema.decodeTo(
      schema,
      SchemaTransformation.transform({
        decode: ({ error }) => ({ ...error, _tag: tag }),
        encode: ({ code, current, message }: S["Encoded"]): Envelope => ({
          error:
            current === undefined
              ? { code, message }
              : { code, current, message },
        }),
      })
    ),
    HttpApiSchema.status(status)
  );

export const errors = {
  BadGateway: onWire(BadGateway, "BadGateway", 502),
  Conflict: onWire(Conflict, "Conflict", 409),
  Forbidden: onWire(Forbidden, "Forbidden", 403),
  Internal: onWire(Internal, "Internal", 500),
  InvalidRequest: onWire(InvalidRequest, "InvalidRequest", 400),
  LengthRequired: onWire(LengthRequired, "LengthRequired", 411),
  MethodNotAllowed: onWire(MethodNotAllowed, "MethodNotAllowed", 405),
  NotFound: onWire(NotFound, "NotFound", 404),
  RateLimited: onWire(RateLimited, "RateLimited", 429),
  TooLarge: onWire(TooLarge, "TooLarge", 413),
  Unauthorized: onWire(Unauthorized, "Unauthorized", 401),
  Unavailable: onWire(Unavailable, "Unavailable", 503),
  UnsupportedMediaType: onWire(
    UnsupportedMediaType,
    "UnsupportedMediaType",
    415
  ),
};

export type ApiFailure =
  | BadGateway
  | Conflict
  | Forbidden
  | Internal
  | InvalidRequest
  | LengthRequired
  | MethodNotAllowed
  | NotFound
  | RateLimited
  | TooLarge
  | Unauthorized
  | Unavailable
  | UnsupportedMediaType;

export const statusOf: Record<ApiFailure["_tag"], number> = {
  BadGateway: 502,
  Conflict: 409,
  Forbidden: 403,
  Internal: 500,
  InvalidRequest: 400,
  LengthRequired: 411,
  MethodNotAllowed: 405,
  NotFound: 404,
  RateLimited: 429,
  TooLarge: 413,
  Unauthorized: 401,
  Unavailable: 503,
  UnsupportedMediaType: 415,
};

const failureTags = new Set<string>(Object.keys(statusOf));

export const isApiFailure = (value: unknown): value is ApiFailure =>
  value instanceof Error &&
  "_tag" in value &&
  typeof value._tag === "string" &&
  failureTags.has(value._tag);

export const notFound = (what: string) =>
  new NotFound({ code: "not_found", message: `${what} not found` });

export const invalid = (message: string) =>
  new InvalidRequest({ code: "invalid_request", message });

// oxlint-disable-next-line anti-slop/no-object-parameters -- A 409 carries whichever canonical object conflicted.
export const conflict = (code: string, message: string, current?: object) =>
  new Conflict(
    current === undefined ? { code, message } : { code, current, message }
  );

export const forbidden = (message: string) =>
  new Forbidden({ code: "forbidden", message });

export const envelopeOf = (error: ApiFailure): Envelope =>
  error._tag === "Conflict" && error.current !== undefined
    ? {
        error: {
          code: error.code,
          current: error.current,
          message: error.message,
        },
      }
    : { error: { code: error.code, message: error.message } };

const fallback = "\u0000";

const annotationsOf = (issue: SchemaIssue.Leaf) => {
  if ("annotations" in issue && issue.annotations !== undefined) {
    return issue.annotations;
  }

  return "ast" in issue ? issue.ast.annotations : undefined;
};

const ownMessage = (issue: SchemaIssue.Leaf) => {
  const annotations = annotationsOf(issue);

  if (issue._tag === "MissingKey") {
    const custom = annotations?.["messageMissingKey"];

    return Predicate.isString(custom) ? custom : `${fallback}is required`;
  }

  const message = SchemaIssue.defaultLeafHook(issue);

  return Predicate.isString(annotations?.["message"])
    ? message
    : `${fallback}${message}`;
};

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1({
  leafHook: ownMessage,
});

export const issueMessage = (issue: SchemaIssue.Issue) => {
  const [first] = formatIssues(issue).issues;

  if (first === undefined) {
    return "Invalid request";
  }

  if (!first.message.startsWith(fallback)) {
    return first.message;
  }

  const text = first.message.slice(fallback.length);

  const field = (first.path ?? [])
    .map((segment) =>
      String(Predicate.isObject(segment) ? segment.key : segment)
    )
    .join(".");

  if (field === "") {
    return text;
  }

  return text === "is required" ? `${field} is required` : `${field}: ${text}`;
};

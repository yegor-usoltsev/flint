import { Schema, SchemaTransformation } from "effect";

import { colors } from "~/lib/colors";

const uuidPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;

export const uuid = (what: string) =>
  Schema.String.pipe(
    Schema.check(
      Schema.isPattern(uuidPattern, { message: `${what} must be a UUID` })
    )
  );

export const TimestampSchema = Schema.String;

export const booleanParam = (name: string) =>
  Schema.Literals(["true", "false"])
    .annotate({ message: `${name} must be true or false` })
    .pipe(
      Schema.decodeTo(
        Schema.Boolean,
        SchemaTransformation.transform({
          decode: (value) => value === "true",
          encode: (value): "false" | "true" => (value ? "true" : "false"),
        })
      )
    );

export const wholeNumberParam = (name: string, maximum: number, minimum = 0) =>
  Schema.String.pipe(
    Schema.check(
      Schema.isPattern(/^\d+$/u, {
        message: `${name} must be a whole number`,
      })
    ),
    Schema.decodeTo(
      Schema.Number.pipe(
        Schema.check(
          Schema.isBetween(
            { maximum, minimum },
            { message: `${name} must be between ${minimum} and ${maximum}` }
          )
        )
      ),
      SchemaTransformation.numberFromString
    )
  );

export const UserRefSchema = Schema.Struct({
  avatarUrl: Schema.String,
  displayName: Schema.String,
  id: Schema.String,
  username: Schema.String,
});

export type UserRef = typeof UserRefSchema.Type;

export const RoleSchema = Schema.Literals(["admin", "member"]);

export type Role = typeof RoleSchema.Type;

export const StatusCategorySchema = Schema.Literals([
  "backlog",
  "unstarted",
  "started",
  "completed",
  "canceled",
]);

export type StatusCategory = typeof StatusCategorySchema.Type;

export const list = <S extends Schema.Top>(item: S) =>
  Schema.mutable(Schema.Array(item));

export const ColorSchema = Schema.Literals(colors).annotate({
  message: `Color must be one of ${colors.join(", ")}`,
});

export const requiredText = (what: string, maxLength: number) =>
  Schema.String.annotate({ message: `${what} must be text` }).pipe(
    Schema.decodeTo(Schema.String, SchemaTransformation.trim()),
    Schema.check(
      Schema.isNonEmpty({ message: `${what} is required` }),
      Schema.isMaxLength(maxLength, {
        message: `${what} must be at most ${maxLength} characters`,
      })
    )
  );

export const requiredKey = <S extends Schema.Top>(what: string, schema: S) =>
  schema.annotateKey({ messageMissingKey: `${what} is required` });

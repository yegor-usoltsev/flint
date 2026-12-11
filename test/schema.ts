import { Schema } from "effect";

export const parse = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- A test parses a response body or request it just received.
  input: unknown
): S["Type"] => Schema.decodeUnknownSync(schema)(input);

export const is = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  input: unknown
): input is S["Type"] => Schema.is(schema)(input);

export const looseStruct = <Fields extends Schema.Struct.Fields>(
  fields: Fields
) =>
  Schema.StructWithRest(Schema.Struct(fields), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]);

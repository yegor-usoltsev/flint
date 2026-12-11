import { Effect, Schema } from "effect";

export const lenient = <S extends Schema.Constraint>(schema: S) =>
  Schema.optional(
    Schema.UndefinedOr(schema).pipe(
      Schema.catchDecoding(() => Effect.succeedSome(undefined))
    )
  );

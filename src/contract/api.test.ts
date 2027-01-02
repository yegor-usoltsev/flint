import { expect, test } from "bun:test";

import { Schema, SchemaAST } from "effect";
import { constVoid } from "effect/Function";
import { HttpApi } from "effect/http-api";

import { FlintApi } from "~/contract/api";

const nullableKeys = (ast: SchemaAST.AST, path = ""): string[] => {
  if (SchemaAST.isObjects(ast)) {
    return ast.propertySignatures.flatMap(({ name, type }) => {
      const at = `${path}.${String(name)}`;

      const undefinedAllowed =
        SchemaAST.isUnion(type) && type.types.some(SchemaAST.isUndefined);

      return [
        ...(SchemaAST.isOptional(type) && undefinedAllowed ? [at] : []),
        ...nullableKeys(type, at),
      ];
    });
  }

  if (SchemaAST.isUnion(ast)) {
    return ast.types.flatMap((type) => nullableKeys(type, path));
  }

  return SchemaAST.isArrays(ast)
    ? [...ast.elements, ...ast.rest].flatMap((type) => nullableKeys(type, path))
    : [];
};

test("a body key is Schema.optionalKey, because Schema.optional sends undefined as null", () => {
  expect(
    nullableKeys(Schema.Struct({ a: Schema.optional(Schema.String) }).ast)
  ).toEqual([".a"]);

  const found: string[] = [];

  HttpApi.reflect(FlintApi, {
    onEndpoint: ({ endpoint, successes }) => {
      const payloads = [...endpoint.payload.values()].flatMap(
        ({ schemas }) => schemas
      );

      for (const { ast } of [...payloads, ...[...successes.values()].flat()]) {
        found.push(
          ...nullableKeys(ast).map(
            (key) => `${endpoint.method} ${endpoint.path} ${key}`
          )
        );
      }
    },
    onGroup: constVoid,
  });

  expect(found).toEqual([]);
});

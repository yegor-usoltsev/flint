import { ByteSize, Effect, Stream } from "effect";
import { HttpIncomingMessage, Multipart } from "effect/http";
import type { HttpServerRequest } from "effect/http";

import { invalid, LengthRequired, TooLarge } from "~/contract/errors";
import { Config } from "~/server/config";

const multipartOverhead = 64 * 1024;

const tooLarge = (limit: number) =>
  new TooLarge({
    code: "too_large",
    message: `Files are limited to ${limit} bytes`,
  });

const multipartFailure = (
  { reason }: Multipart.MultipartError,
  limit: number
) =>
  reason._tag === "BodyTooLarge" ||
  reason._tag === "FieldTooLarge" ||
  reason._tag === "FileTooLarge"
    ? tooLarge(limit)
    : invalid("Body must be multipart/form-data");

export interface Upload {
  bytes: Uint8Array<ArrayBuffer>;
  contentType: string;
  name: string;
}

export const readUpload = Effect.fn("readUpload")(function* (
  request: HttpServerRequest.HttpServerRequest
) {
  const { maxUploadBytes } = yield* Config;
  const length = request.headers["content-length"];

  if (length === undefined || !/^\d+$/u.test(length)) {
    return yield* new LengthRequired({
      code: "length_required",
      message: "Content-Length is required",
    });
  }

  if (Number(length) > maxUploadBytes + multipartOverhead) {
    return yield* tooLarge(maxUploadBytes);
  }

  const parts = yield* request.multipartStream.pipe(
    Stream.mapEffect((part) =>
      Multipart.isFile(part) && part.key === "file"
        ? Effect.map(part.contentEffect, (bytes): Upload => ({
            bytes: new Uint8Array(bytes),
            contentType: part.contentType,
            name: part.name,
          }))
        : Effect.succeed(null)
    ),
    Stream.runCollect,
    Effect.provideService(
      HttpIncomingMessage.MaxBodySize,
      ByteSize.bytes(maxUploadBytes + multipartOverhead)
    ),
    Effect.provideService(
      Multipart.MaxFileSize,
      ByteSize.bytes(maxUploadBytes + multipartOverhead)
    ),
    Effect.catchTag("MultipartError", (error) =>
      error.reason._tag === "InternalError"
        ? Effect.die(error)
        : Effect.fail(multipartFailure(error, maxUploadBytes))
    )
  );

  const file = parts.find((part) => part !== null);

  if (file === undefined) {
    return yield* invalid("Missing the file field");
  }

  if (file.bytes.byteLength > maxUploadBytes) {
    return yield* tooLarge(maxUploadBytes);
  }

  return file;
});

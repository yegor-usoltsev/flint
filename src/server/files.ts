import { Effect } from "effect";

import type { Actor } from "~/contract/auth";
import { findFile } from "~/server/attachments/records";
import type { StoredFile } from "~/server/attachments/records";
import { Db } from "~/server/db/db";
import { imageQueue, normalizedTypes, thumbnailOf } from "~/server/images";
import { Storage } from "~/server/storage/storage";

const cacheControl = "private, max-age=3600";

const inlineTypes = new Set([
  "audio/aac",
  "audio/flac",
  "audio/mp4",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
  "text/plain",
  "video/mp4",
  "video/ogg",
  "video/quicktime",
  "video/webm",
]);

const asciiFallback = (filename: string) =>
  filename.replaceAll(/[^\u0020-\u007E]|["\\]/gu, "_");

const byteRange = (header: string | null, size: number) => {
  const match = /^bytes=(?<first>\d*)-(?<last>\d*)$/u.exec(header ?? "");

  if (match?.groups === undefined) {
    return null;
  }

  const { first = "", last = "" } = match.groups;

  if (first === "") {
    const start = Math.max(size - Number(last), 0);

    return last === "" || start >= size
      ? "unsatisfiable"
      : { end: size - 1, start };
  }

  const start = Number(first);
  const end = last === "" ? size - 1 : Math.min(Number(last), size - 1);

  return start > end ? "unsatisfiable" : { end, start };
};

const storedThumbnail = Effect.fn("storedThumbnail")(function* (
  actor: Actor,
  id: string,
  { storageKey, thumbnail }: StoredFile
) {
  if (thumbnail !== null) {
    return thumbnail;
  }

  const db = yield* Db;
  const storage = yield* Storage;

  const created = yield* imageQueue(
    actor.userId,
    storage.get(storageKey).pipe(
      Effect.catch(Effect.die),
      Effect.flatMap((bytes) =>
        Effect.uninterruptible(
          Effect.promise(async () => await thumbnailOf(bytes))
        )
      )
    )
  );

  yield* db`
    update attachments set thumbnail = ${created ?? new Uint8Array()}
    where id = ${id}
  `;

  return created;
});

export const downloadFile = Effect.fn("downloadFile")(function* (
  actor: Actor,
  id: string,
  request: Request
) {
  const file = yield* findFile(actor, id);
  const storage = yield* Storage;

  const thumbnail =
    new URL(request.url).searchParams.has("thumb") &&
    normalizedTypes.has(file.contentType) &&
    file.thumbnail?.byteLength !== 0;

  const etag = `"${id}"`;
  const thumbnailEtag = `"${id}.thumb"`;

  if (
    request.headers.get("if-none-match") === (thumbnail ? thumbnailEtag : etag)
  ) {
    return new Response(null, {
      headers: {
        "Cache-Control": cacheControl,
        ETag: thumbnail ? thumbnailEtag : etag,
      },
      status: 304,
    });
  }

  const disposition = inlineTypes.has(file.contentType)
    ? "inline"
    : "attachment";

  const headers = {
    "Accept-Ranges": "bytes",
    "Cache-Control": cacheControl,
    "Content-Disposition": `${disposition}; filename="${asciiFallback(file.filename)}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
    "Content-Security-Policy":
      "default-src 'none'; media-src 'self'; sandbox allow-same-origin",
    "Content-Type": file.contentType,
    ETag: etag,
    "X-Content-Type-Options": "nosniff",
  };

  const bytes = thumbnail ? yield* storedThumbnail(actor, id, file) : null;

  if (bytes !== null) {
    return new Response(bytes, {
      headers: {
        ...headers,
        "Content-Length": String(bytes.byteLength),
        "Content-Type": "image/webp",
        ETag: thumbnailEtag,
      },
    });
  }

  const range = byteRange(request.headers.get("range"), file.size);

  if (range === "unsatisfiable") {
    return new Response(null, {
      headers: { ...headers, "Content-Range": `bytes */${file.size}` },
      status: 416,
    });
  }

  const { end, start } = range ?? { end: file.size - 1, start: 0 };

  const response = new Response(storage.open(file.storageKey, { end, start }), {
    headers: { ...headers, "Content-Length": String(end - start + 1) },
    status: range === null ? 200 : 206,
  });

  if (range !== null) {
    response.headers.set("Content-Range", `bytes ${start}-${end}/${file.size}`);
  }

  return response;
});

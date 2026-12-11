import { Effect, Semaphore } from "effect";
import { HttpServerRequest } from "effect/http";

import type { Attachment } from "~/contract/attachments";
import type { Actor } from "~/contract/auth";
import {
  conflict,
  invalid,
  notFound,
  RateLimited,
  Unavailable,
} from "~/contract/errors";
import type { NotFound } from "~/contract/errors";
import {
  cleanContentType,
  cleanFilename,
  withExtension,
} from "~/server/attachments/file-names";
import { readUpload } from "~/server/attachments/multipart";
import type { Upload } from "~/server/attachments/multipart";
import {
  attachmentColumns,
  findTarget,
  notifyChange,
} from "~/server/attachments/targets";
import type { AttachmentTarget } from "~/server/attachments/targets";
import { Config } from "~/server/config";
import { Db, jsonDates, SqlError } from "~/server/db/db";
import {
  imageQueue,
  imageSides,
  normalizeImage,
  normalizedTypes,
} from "~/server/images";
import { selectIssue } from "~/server/issues/read";
import { keyedSlots } from "~/server/limits";
import { ObjectDeletions } from "~/server/storage/deletions";
import { Storage } from "~/server/storage/storage";

const concurrentBodies = 4;

const uploading = keyedSlots();
const bodySlots = Semaphore.makeUnsafe(concurrentBodies);

const normalize = Effect.fn("normalize")(function* (
  userId: string,
  file: Upload,
  contentType: string,
  maxSide: number
) {
  const filename = cleanFilename(file.name);

  const image = normalizedTypes.has(contentType)
    ? yield* imageQueue(userId, normalizeImage(file.bytes, maxSide))
    : null;

  return image === null
    ? {
        body: file.bytes,
        contentType,
        filename,
        normalized: false,
        size: file.bytes.byteLength,
      }
    : {
        body: image.data,
        contentType: image.type,
        filename: withExtension(filename, image.extensions),
        normalized: true,
        size: image.data.byteLength,
      };
});

const logoError = () => invalid("A logo must be a JPEG, PNG or WebP image");

const prepareUpload = Effect.fn("prepareUpload")(function* (
  actor: Actor,
  attachmentTarget: AttachmentTarget,
  request: HttpServerRequest.HttpServerRequest,
  intendedId: string | undefined
) {
  const target = yield* findTarget(actor, attachmentTarget);

  if (target.issueId !== null) {
    const issue = yield* selectIssue(target.issueId);

    if (issue.deletedAt !== null) {
      return yield* conflict("deleted", `${issue.key} is deleted`, issue);
    }
  }

  const file = yield* readUpload(request);
  const id = intendedId ?? Bun.randomUUIDv7();
  const key = `${target.workspaceId}/${id}`;
  const claimedType = cleanContentType(file.contentType);
  const logo = "logoOf" in attachmentTarget;

  if (logo && !normalizedTypes.has(claimedType)) {
    return yield* logoError();
  }

  const { body, contentType, filename, normalized, size } = yield* normalize(
    actor.userId,
    file,
    claimedType,
    logo ? imageSides.logo : imageSides.attachment
  );

  if (logo && !normalized) {
    return yield* logoError();
  }

  return {
    body,
    contentType,
    filename,
    id,
    intended: intendedId !== undefined,
    key,
    size,
    target,
  };
});

export const lostIntent = (error: SqlError) => error.errno === "F1001";

export const uploadExpired = () =>
  new Unavailable({
    code: "unavailable",
    message: "The upload took too long to save; send the file again",
  });

const saveUpload = Effect.fn("saveUpload")(function* (
  actor: Actor,
  {
    body,
    contentType,
    filename,
    id,
    intended,
    key,
    size,
    target,
  }: Effect.Success<ReturnType<typeof prepareUpload>>
) {
  const storage = yield* Storage;
  const deletions = yield* ObjectDeletions;

  if (!intended) {
    yield* deletions.intend(key).pipe(Effect.catch(Effect.die));
  }

  yield* storage
    .put(key, body, { type: contentType })
    .pipe(Effect.catch(Effect.die));

  yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* db`
        insert into attachments (
          id, workspace_id, issue_id, wiki_page_id, uploader_id, storage_key,
          filename, content_type, size_bytes
        ) values (
          ${id}, ${target.workspaceId}, ${target.issueId}, ${target.pageId},
          ${actor.userId}, ${key}, ${filename}, ${contentType}, ${size}
        )
      `;

      yield* Db.afterCommit(notifyChange(target, id));
    })
  ).pipe(
    Effect.onError(() =>
      (intended ? Effect.void : ObjectDeletions.enqueue([key])).pipe(
        Effect.andThen(ObjectDeletions.wake),
        Effect.catchCause((cause) =>
          Effect.logError(
            "Queueing an unsaved upload for deletion failed",
            cause
          )
        )
      )
    ),
    Effect.catchIf(
      (error): error is SqlError => error instanceof SqlError,
      (error): Effect.Effect<never, NotFound | SqlError | Unavailable> => {
        if (error.errno === "23503") {
          return Effect.fail(
            notFound(target.issueId === null ? "Wiki page" : "Issue")
          );
        }

        return Effect.fail(lostIntent(error) ? uploadExpired() : error);
      }
    )
  );

  const db = yield* Db;

  const [attachment] = yield* db<Attachment>`
    select ${attachmentColumns}
    from attachments a join users u on u.id = a.uploader_id
    where a.id = ${id}
  `;

  if (attachment === undefined) {
    return yield* notFound("File");
  }

  return jsonDates(attachment);
});

const upload = Effect.fn("upload")(function* (
  actor: Actor,
  attachmentTarget: AttachmentTarget,
  request: HttpServerRequest.HttpServerRequest,
  fromClient: boolean,
  intendedId?: string
) {
  const { uploadsPerUser } = yield* Config;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const read = Effect.andThen(
        uploading.take(
          actor.userId,
          uploadsPerUser,
          new RateLimited({
            code: "rate_limited",
            message: `Up to ${uploadsPerUser} uploads run at once; wait for one to finish`,
          })
        ),
        bodySlots.withPermits(1)(
          prepareUpload(actor, attachmentTarget, request, intendedId)
        )
      );

      const prepared = yield* fromClient ? Effect.interruptible(read) : read;

      return yield* saveUpload(actor, prepared);
    })
  );
});

export const uploadAttachment = (
  actor: Actor,
  target: AttachmentTarget,
  request: HttpServerRequest.HttpServerRequest
) => upload(actor, target, request, true);

export const uploadFile = Effect.fn("uploadFile")(function* (
  actor: Actor,
  target: AttachmentTarget,
  file: File,
  intendedId?: string
) {
  const { appUrl } = yield* Config;
  const form = new FormData();

  form.append("file", file);

  const body = yield* Effect.promise(
    async () => await new Response(form).blob()
  );

  return yield* upload(
    actor,
    target,
    HttpServerRequest.fromWeb(
      new Request(appUrl, {
        body,
        headers: {
          "content-length": String(body.size),
          "content-type": body.type,
        },
        method: "POST",
      })
    ),
    false,
    intendedId
  );
});

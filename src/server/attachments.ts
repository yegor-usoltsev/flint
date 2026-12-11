import { ByteSize, Effect, Semaphore, Stream } from "effect";
import { HttpIncomingMessage, HttpServerRequest, Multipart } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import type { Attachment } from "~/contract/attachments";
import type { Actor } from "~/contract/auth";
import {
  conflict,
  invalid,
  LengthRequired,
  notFound,
  RateLimited,
  TooLarge,
} from "~/contract/errors";
import type { RealtimeEvent } from "~/lib/api-types";
import {
  findProject,
  isUuid,
  requireRole,
  requireWorkspace,
  userRef,
  workspaceRole,
} from "~/server/access";
import { Config } from "~/server/config";
import { Db, jsonDates, SqlError, sql } from "~/server/db/db";
import { withActor } from "~/server/http/actor";
import type { GroupLayer } from "~/server/http/actor";
import { imageSides, normalizeImage, normalizedTypes } from "~/server/images";
import { findIssue, selectIssue } from "~/server/issues/read";
import { fairQueue, keyedSlots } from "~/server/limits";
import { Realtime } from "~/server/realtime/hub";
import { ObjectDeletions } from "~/server/storage/deletions";
import { Storage } from "~/server/storage/storage";
import { findPageById } from "~/server/wiki/read";

const multipartOverhead = 64 * 1024;
const concurrentBodies = 4;

interface Target {
  issueId: string | null;
  pageId: string | null;
  projectId: string | null;
  workspaceId: string;
}

export type AttachmentTarget =
  | { issueKey: string }
  | { logoOf: string }
  | { pageId: string }
  | { projectKey: string };

const findTarget = Effect.fn("findTarget")(function* (
  actor: Actor,
  target: AttachmentTarget
) {
  if ("issueKey" in target) {
    const issue = yield* findIssue(actor, target.issueKey);

    return {
      issueId: issue.id,
      pageId: null,
      projectId: issue.projectId,
      workspaceId: issue.workspaceId,
    } satisfies Target;
  }

  if ("logoOf" in target) {
    const workspace = yield* requireWorkspace(actor, target.logoOf, "admin");

    return {
      issueId: null,
      pageId: null,
      projectId: null,
      workspaceId: workspace.id,
    } satisfies Target;
  }

  if ("projectKey" in target) {
    const { project, workspaceId } = yield* findProject(
      actor,
      target.projectKey
    );

    return {
      issueId: null,
      pageId: null,
      projectId: project.id,
      workspaceId,
    } satisfies Target;
  }

  const page = yield* findPageById(actor, target.pageId);

  return {
    issueId: null,
    pageId: page.id,
    projectId: null,
    workspaceId: page.workspaceId,
  } satisfies Target;
});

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

interface Upload {
  bytes: Uint8Array<ArrayBuffer>;
  contentType: string;
  name: string;
}

const readUpload = Effect.fn("readUpload")(function* (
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

const cleanFilename = (name: string) => {
  const base = name
    .replaceAll("%22", '"')
    .replace(/^.*[\\/]/u, "")
    .replaceAll(/\p{Cc}/gu, "");

  const trimmed = base.trim().slice(0, 200);

  return trimmed === "" ? "file" : trimmed;
};

const cleanContentType = (type: string) => {
  const essence = type.split(";")[0]?.trim().toLowerCase() ?? "";

  return /^[\w.+-]+\/[\w.+-]+$/u.test(essence)
    ? essence
    : "application/octet-stream";
};

export const imageQueue = fairQueue();

const uploading = keyedSlots();
const bodySlots = Semaphore.makeUnsafe(concurrentBodies);

const withExtension = (filename: string, extensions: readonly string[]) => {
  const extension = /\.[^.]*$/u.exec(filename)?.[0] ?? "";

  return extensions.includes(extension.toLowerCase())
    ? filename
    : `${filename.slice(0, filename.length - extension.length)}${extensions[0]}`;
};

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

const attachmentColumns = sql`
  a.id, a.filename, a.content_type as "contentType",
  a.size_bytes::float8 as size, '/files/' || a.id as url,
  a.issue_id as "issueId", a.wiki_page_id as "pageId",
  a.created_at as "createdAt",
  ${userRef} as uploader
`;

const notifyChange = (target: Target, id: string) => {
  const event: RealtimeEvent = {
    entity: "attachment",
    id,
    projectId: target.projectId,
  };

  if (target.issueId !== null) {
    event.issueId = target.issueId;
  }

  if (target.pageId !== null) {
    event.pageId = target.pageId;
  }

  return Realtime.publish(target.workspaceId, event);
};

export const listAttachments = Effect.fn("listAttachments")(function* (
  actor: Actor,
  attachmentTarget: AttachmentTarget
) {
  const target = yield* findTarget(actor, attachmentTarget);
  const db = yield* Db;

  const attachments = yield* db<Attachment>`
    select ${attachmentColumns}
    from attachments a join users u on u.id = a.uploader_id
    where a.issue_id is not distinct from ${target.issueId}::uuid
      and a.wiki_page_id is not distinct from ${target.pageId}::uuid
    order by a.created_at, a.id
  `;

  return attachments.map(jsonDates);
});

const logoError = () => invalid("A logo must be a JPEG, PNG or WebP image");

const prepareUpload = Effect.fn("prepareUpload")(function* (
  actor: Actor,
  attachmentTarget: AttachmentTarget,
  request: HttpServerRequest.HttpServerRequest
) {
  const target = yield* findTarget(actor, attachmentTarget);

  if (target.issueId !== null) {
    const issue = yield* selectIssue(target.issueId);

    if (issue.deletedAt !== null) {
      return yield* conflict("deleted", `${issue.key} is deleted`, issue);
    }
  }

  const file = yield* readUpload(request);
  const id = Bun.randomUUIDv7();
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

  return { body, contentType, filename, id, key, size, target };
});

const saveUpload = Effect.fn("saveUpload")(function* (
  actor: Actor,
  {
    body,
    contentType,
    filename,
    id,
    key,
    size,
    target,
  }: Effect.Success<ReturnType<typeof prepareUpload>>
) {
  const storage = yield* Storage;
  const deletions = yield* ObjectDeletions;

  yield* deletions.intend(key).pipe(Effect.catch(Effect.die));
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
      ObjectDeletions.enqueue([key]).pipe(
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
      (error) => error instanceof SqlError && error.errno === "23503",
      () => notFound(target.issueId === null ? "Wiki page" : "Issue")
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
  fromClient: boolean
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
          prepareUpload(actor, attachmentTarget, request)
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
  file: File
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
    false
  );
});

export interface StoredFile extends Target {
  contentType: string;
  filename: string;
  size: number;
  storageKey: string;
  thumbnail: Uint8Array<ArrayBuffer> | null;
}

export const findFile = Effect.fn("findFile")(function* (
  actor: Actor,
  id: string
) {
  const db = yield* Db;

  const [file] = isUuid(id)
    ? yield* db<StoredFile>`
        select a.issue_id as "issueId", a.wiki_page_id as "pageId",
          i.project_id as "projectId",
          a.workspace_id as "workspaceId", a.content_type as "contentType",
          a.filename, a.size_bytes::float8 as size,
          a.storage_key as "storageKey", a.thumbnail
        from attachments a
        left join issues i on i.id = a.issue_id
        where a.id = ${id}
      `
    : [];

  const role =
    file === undefined ? null : yield* workspaceRole(actor, file.workspaceId);

  if (file === undefined || role === null) {
    return yield* notFound("File");
  }

  return { ...file, role };
});

export const deleteAttachment = Effect.fn("deleteAttachment")(function* (
  actor: Actor,
  id: string
) {
  const file = yield* findFile(actor, id);

  if (file.issueId === null && file.pageId === null) {
    yield* requireRole(file.role, "admin");
  }

  yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* db`delete from attachments where id = ${id}`;
      yield* Db.afterCommit(
        Effect.andThen(ObjectDeletions.wake, notifyChange(file, id))
      );
    })
  );
});

export const AttachmentsHandlers: GroupLayer<"attachments"> =
  HttpApiBuilder.group(FlintApi, "attachments", (handlers) =>
    handlers
      .handle("listIssue", ({ params }) =>
        withActor((actor) =>
          listAttachments(actor, { issueKey: params.issueKey })
        )
      )
      .handleRaw("uploadIssue", ({ params, request }) =>
        withActor((actor) =>
          uploadAttachment(actor, { issueKey: params.issueKey }, request)
        )
      )
      .handle("listPage", ({ params }) =>
        withActor((actor) => listAttachments(actor, { pageId: params.pageId }))
      )
      .handleRaw("uploadPage", ({ params, request }) =>
        withActor((actor) =>
          uploadAttachment(actor, { pageId: params.pageId }, request)
        )
      )
      .handleRaw("uploadProject", ({ params, request }) =>
        withActor((actor) =>
          uploadAttachment(actor, { projectKey: params.key }, request)
        )
      )
      .handle("delete", ({ params }) =>
        withActor((actor) => deleteAttachment(actor, params.attachmentId))
      )
  );

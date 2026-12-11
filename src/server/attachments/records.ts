import { Effect } from "effect";

import type { Attachment } from "~/contract/attachments";
import type { Actor } from "~/contract/auth";
import { notFound } from "~/contract/errors";
import { isUuid, requireRole, workspaceRole } from "~/server/access";
import {
  attachmentColumns,
  findTarget,
  notifyChange,
} from "~/server/attachments/targets";
import type { AttachmentTarget, Target } from "~/server/attachments/targets";
import { Db, jsonDates } from "~/server/db/db";
import { ObjectDeletions } from "~/server/storage/deletions";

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

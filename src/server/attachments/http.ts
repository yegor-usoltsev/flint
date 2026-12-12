import { HttpApiBuilder } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import {
  deleteAttachment,
  listAttachments,
} from "~/server/attachments/records";
import { uploadAttachment } from "~/server/attachments/upload";
import { withActor } from "~/server/http/actor";
import type { GroupLayer } from "~/server/http/actor";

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

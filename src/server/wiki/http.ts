import { HttpApiBuilder } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import { withActor } from "~/server/http/actor";
import type { GroupLayer } from "~/server/http/actor";
import { movePage } from "~/server/wiki/move";
import {
  getPage,
  getPageById,
  getRevision,
  listPages,
  listRevisions,
} from "~/server/wiki/read";
import { restoreRevision } from "~/server/wiki/revisions";
import { deletePage, deletePageById, restorePage } from "~/server/wiki/trash";
import { patchPage, putPage } from "~/server/wiki/write";

export const WikiHandlers: GroupLayer<"wiki"> = HttpApiBuilder.group(
  FlintApi,
  "wiki",
  (handlers) =>
    handlers
      .handle("list", ({ params, query }) =>
        withActor((actor) => listPages(actor, params.slug, query.prefix ?? ""))
      )
      .handle("get", ({ params }) =>
        withActor((actor) => getPage(actor, params.slug, params.path))
      )
      .handle("put", ({ params, payload }) =>
        withActor((actor) => putPage(actor, params, payload))
      )
      .handle("patch", ({ params, payload }) =>
        withActor((actor) => patchPage(actor, params, payload))
      )
      .handle("delete", ({ params }) =>
        withActor((actor) => deletePage(actor, params.slug, params.path))
      )
      .handle("getById", ({ params }) =>
        withActor((actor) => getPageById(actor, params.pageId))
      )
      .handle("deleteById", ({ params }) =>
        withActor((actor) => deletePageById(actor, params.pageId))
      )
      .handle("move", ({ params, payload }) =>
        withActor((actor) => movePage(actor, params.pageId, payload))
      )
      .handle("restore", ({ params }) =>
        withActor((actor) => restorePage(actor, params.pageId))
      )
      .handle("revisions", ({ params }) =>
        withActor((actor) => listRevisions(actor, params.pageId))
      )
      .handle("revision", ({ params }) =>
        withActor((actor) => getRevision(actor, params.pageId, params.revision))
      )
      .handle("restoreRevision", ({ params }) =>
        withActor((actor) =>
          restoreRevision(actor, params.pageId, params.revision)
        )
      )
);

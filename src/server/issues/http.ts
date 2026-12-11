import { Effect } from "effect";
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import { withActor } from "~/server/http/actor";
import type { GroupLayer } from "~/server/http/actor";
import {
  countProjectIssues,
  getIssue,
  listIssueEvents,
  listProjectIssues,
  listWorkspaceIssues,
} from "~/server/issues/read";
import {
  createIssue,
  deleteIssue,
  restoreIssue,
  updateIssue,
} from "~/server/issues/write";

const page = ({
  issues,
  total,
}: Effect.Success<ReturnType<typeof listProjectIssues>>) =>
  HttpApiSchema.withHeaders({
    body: issues,
    headers: { "x-total-count": total },
  });

export const IssuesHandlers: GroupLayer<"issues"> = HttpApiBuilder.group(
  FlintApi,
  "issues",
  (handlers) =>
    handlers
      .handle("listProject", ({ params, query }) =>
        withActor((actor) =>
          Effect.map(listProjectIssues(actor, params.key, query), page)
        )
      )
      .handle("create", ({ params, payload }) =>
        withActor((actor) => createIssue(actor, params.key, payload))
      )
      .handle("counts", ({ params, query }) =>
        withActor((actor) => countProjectIssues(actor, params.key, query))
      )
      .handle("listWorkspace", ({ params, query }) =>
        withActor((actor) =>
          Effect.map(listWorkspaceIssues(actor, params.slug, query), page)
        )
      )
      .handle("get", ({ params }) =>
        withActor((actor) => getIssue(actor, params.issueKey))
      )
      .handle("update", ({ params, payload }) =>
        withActor((actor) => updateIssue(actor, params.issueKey, payload))
      )
      .handle("delete", ({ params }) =>
        withActor((actor) => deleteIssue(actor, params.issueKey))
      )
      .handle("restore", ({ params }) =>
        withActor((actor) => restoreIssue(actor, params.issueKey))
      )
      .handle("activity", ({ params }) =>
        withActor((actor) => listIssueEvents(actor, params.issueKey))
      )
);

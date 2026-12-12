import { Effect } from "effect";

import type { Actor } from "~/contract/auth";
import type { RealtimeEvent } from "~/lib/api-types";
import { findProject, requireWorkspace, userRef } from "~/server/access";
import { sql } from "~/server/db/db";
import { findIssue } from "~/server/issues/read";
import { Realtime } from "~/server/realtime/hub";
import { findPageById } from "~/server/wiki/read";

export interface Target {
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

export const findTarget = Effect.fn("findTarget")(function* (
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

export const attachmentColumns = sql`
  a.id, a.filename, a.content_type as "contentType",
  a.size_bytes::float8 as size, '/files/' || a.id as url,
  a.issue_id as "issueId", a.wiki_page_id as "pageId",
  a.created_at as "createdAt",
  ${userRef} as uploader
`;

export const notifyChange = (target: Target, id: string) => {
  const event: RealtimeEvent = {
    id,
    entity: "attachment",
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

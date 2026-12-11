import { Effect, Struct } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import type { Actor } from "~/contract/auth";
import type {
  Comment,
  CreateComment,
  UpdateComment,
} from "~/contract/comments";
import { conflict, forbidden, notFound } from "~/contract/errors";
import { isUuid, userRef, workspaceRole } from "~/server/access";
import { Db, jsonDates, sql } from "~/server/db/db";
import { withActor } from "~/server/http/actor";
import type { GroupLayer } from "~/server/http/actor";
import { recordEvents } from "~/server/issues/events";
import { findIssue, selectIssue } from "~/server/issues/read";
import { lockIssue } from "~/server/issues/write";
import { Realtime } from "~/server/realtime/hub";

const commentColumns = sql`
  c.id, c.issue_id as "issueId", c.body_md as body,
  c.created_at as "createdAt", c.edited_at as "editedAt", c.version,
  c.via_token_id is not null as "viaApi", ${userRef} as author
`;

const selectComment = Effect.fn("selectComment")(function* (id: string) {
  const db = yield* Db;

  const [comment] = yield* db<Comment>`
    select ${commentColumns}
    from comments c
    join users u on u.id = c.author_id
    where c.id = ${id} and c.deleted_at is null
  `;

  if (comment === undefined) {
    return yield* notFound("Comment");
  }

  return jsonDates(comment);
});

export const listComments = Effect.fn("listComments")(function* (
  actor: Actor,
  key: string
) {
  const issue = yield* findIssue(actor, key);
  const db = yield* Db;

  const comments = yield* db<Comment>`
    select ${commentColumns}
    from comments c
    join users u on u.id = c.author_id
    where c.issue_id = ${issue.id} and c.deleted_at is null
    order by c.created_at, c.id
  `;

  return comments.map(jsonDates);
});

const lockLiveIssue = Effect.fn("lockLiveIssue")(function* (id: string) {
  const row = yield* lockIssue(id);

  if (row.deletedAt !== null) {
    const issue = yield* selectIssue(id);

    yield* conflict("deleted", `${issue.key} is deleted`, issue);
  }
});

interface CommentEvent {
  issueId: string;
  projectId: string;
  workspaceId: string;
}

const commentChanged = (actor: Actor, id: string, target: CommentEvent) =>
  Realtime.publish(target.workspaceId, {
    actorId: actor.userId,
    entity: "comment",
    id,
    issueId: target.issueId,
    projectId: target.projectId,
  });

export const createComment = Effect.fn("createComment")(function* (
  actor: Actor,
  key: string,
  { body, id = Bun.randomUUIDv7() }: CreateComment
) {
  const issue = yield* findIssue(actor, key);

  return yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* lockLiveIssue(issue.id);

      const inserted = yield* db<{ id: string }>`
        insert into comments (id, issue_id, author_id, via_token_id, body_md)
        values (
          ${id}, ${issue.id}, ${actor.userId}, ${actor.tokenId ?? null}, ${body}
        )
        on conflict (id) do nothing
        returning id
      `;

      if (inserted.length === 0) {
        return yield* conflict("conflict", "A comment with this id exists");
      }

      yield* recordEvents(actor, issue.id, [
        { kind: "comment_created", to: id },
      ]);
      yield* Db.afterCommit(
        commentChanged(actor, id, {
          issueId: issue.id,
          projectId: issue.projectId,
          workspaceId: issue.workspaceId,
        })
      );

      return yield* selectComment(id);
    })
  );
});

interface OwnComment extends CommentEvent {
  authorId: string;
}

const findOwnComment = Effect.fn("findOwnComment")(function* (
  actor: Actor,
  id: string
) {
  const db = yield* Db;

  const [comment] = isUuid(id)
    ? yield* db<OwnComment>`
        select c.author_id as "authorId", c.issue_id as "issueId",
          i.project_id as "projectId", p.workspace_id as "workspaceId"
        from comments c
        join issues i on i.id = c.issue_id
        join projects p on p.id = i.project_id
        where c.id = ${id} and c.deleted_at is null
      `
    : [];

  const role =
    comment === undefined
      ? null
      : yield* workspaceRole(actor, comment.workspaceId);

  if (comment === undefined || role === null) {
    return yield* notFound("Comment");
  }

  if (comment.authorId !== actor.userId) {
    return yield* forbidden("Only the author can change a comment");
  }

  return comment;
});

const changeComment = Effect.fn("changeComment")(function* (
  actor: Actor,
  id: string,
  body: string | null,
  version?: number
) {
  const comment = yield* findOwnComment(actor, id);

  yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* lockLiveIssue(comment.issueId);

      const changed =
        body === null
          ? yield* db<{ id: string }>`
              update comments set deleted_at = now()
              where id = ${id} and deleted_at is null returning id
            `
          : yield* db<{ id: string }>`
              update comments
              set body_md = ${body}, edited_at = now(), version = version + 1
              where id = ${id} and deleted_at is null
                and (${version ?? null}::int is null or version = ${version ?? null})
              returning id
            `;

      if (changed.length === 0) {
        return yield* body === null
          ? notFound("Comment")
          : conflict(
              "conflict",
              "The comment changed since you started editing it",
              yield* selectComment(id)
            );
      }

      yield* recordEvents(actor, comment.issueId, [
        { kind: body === null ? "comment_deleted" : "comment_edited", to: id },
      ]);

      return yield* Db.afterCommit(commentChanged(actor, id, comment));
    })
  );
});

export const updateComment = Effect.fn("updateComment")(function* (
  actor: Actor,
  id: string,
  { body, version }: UpdateComment
) {
  yield* changeComment(actor, id, body, version);

  return yield* selectComment(id);
});

export const deleteComment = (actor: Actor, id: string) =>
  changeComment(actor, id, null);

export const getComment = Effect.fn("getComment")(function* (
  actor: Actor,
  id: string
) {
  const db = yield* Db;

  const [comment] = isUuid(id)
    ? yield* db<Comment & { workspaceId: string }>`
        select ${commentColumns}, p.workspace_id as "workspaceId"
        from comments c
        join users u on u.id = c.author_id
        join issues i on i.id = c.issue_id
        join projects p on p.id = i.project_id
        where c.id = ${id} and c.deleted_at is null
      `
    : [];

  const role =
    comment === undefined
      ? null
      : yield* workspaceRole(actor, comment.workspaceId);

  if (comment === undefined || role === null) {
    return yield* notFound("Comment");
  }

  return jsonDates(Struct.omit(comment, ["workspaceId"]));
});

export const CommentsHandlers: GroupLayer<"comments"> = HttpApiBuilder.group(
  FlintApi,
  "comments",
  (handlers) =>
    handlers
      .handle("list", ({ params }) =>
        withActor((actor) => listComments(actor, params.issueKey))
      )
      .handle("create", ({ params, payload }) =>
        withActor((actor) => createComment(actor, params.issueKey, payload))
      )
      .handle("get", ({ params }) =>
        withActor((actor) => getComment(actor, params.commentId))
      )
      .handle("update", ({ params, payload }) =>
        withActor((actor) => updateComment(actor, params.commentId, payload))
      )
      .handle("delete", ({ params }) =>
        withActor((actor) => deleteComment(actor, params.commentId))
      )
);

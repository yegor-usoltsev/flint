import { Effect, Schema } from "effect";

import type { Actor } from "~/contract/auth";
import { conflict, invalid, issueMessage, notFound } from "~/contract/errors";
import { maxWikiBody, WikiPathSchema } from "~/contract/wiki";
import type {
  PatchPage,
  PutPage,
  WikiNodeKind,
  WikiPage,
  WikiPageSummary,
} from "~/contract/wiki";
import { requireWorkspace } from "~/server/access";
import { Db } from "~/server/db/db";
import { Embeddings } from "~/server/integrations/openrouter";
import { Realtime } from "~/server/realtime/hub";
import { titleFromPath } from "~/server/wiki/paths";
import { selectPage } from "~/server/wiki/read";
import { saveRevision } from "~/server/wiki/revisions";
import type { PageRow } from "~/server/wiki/revisions";
import { ensureParents, insertNode, lockTree } from "~/server/wiki/tree";

const decodePath = Schema.decodeUnknownEffect(WikiPathSchema);

const validPath = (path: string) =>
  decodePath(path).pipe(
    Effect.mapError((failure) => invalid(issueMessage(failure.issue)))
  );

const summaryOf = ({
  body: _body,
  createdAt: _createdAt,
  workspaceSlug: _workspaceSlug,
  ...summary
}: WikiPage): WikiPageSummary => summary;

type WriteOptions = Pick<
  PutPage,
  "baseRevision" | "id" | "kind" | "sortKey" | "title"
>;

interface Target {
  path: string;
  slug: string;
}

const lockPage = Effect.fn("lockPage")(function* (
  workspaceId: string,
  path: string
) {
  const db = yield* Db;

  const [row] = yield* db<PageRow>`
    select id, kind, title, body_md as body, revision from wiki_pages
    where workspace_id = ${workspaceId} and path = ${path}
      and deleted_at is null
    for update
  `;

  return row;
});

const checkWrite = Effect.fn("checkWrite")(function* (
  page: PageRow,
  path: string,
  options: WriteOptions
) {
  const { baseRevision } = options;

  if (options.id !== undefined && options.id !== page.id) {
    return yield* conflict(
      "conflict",
      `${path} is now a different page`,
      yield* selectPage(page.id)
    );
  }

  if (baseRevision !== undefined && baseRevision !== page.revision) {
    return yield* conflict(
      "conflict",
      baseRevision === 0
        ? `${path} already exists`
        : `${path} changed since revision ${baseRevision}`,
      yield* selectPage(page.id)
    );
  }

  if (options.kind !== undefined && options.kind !== page.kind) {
    return yield* conflict(
      "conflict",
      `${path} is a ${page.kind}`,
      yield* selectPage(page.id)
    );
  }

  return page;
});

const writePage = Effect.fn("writePage")(function* (
  actor: Actor,
  target: Target,
  options: WriteOptions,
  bodyOf: (body: string | undefined) => string
) {
  const path = yield* validPath(target.path);
  const workspace = yield* requireWorkspace(actor, target.slug);
  const { baseRevision } = options;

  const contentOf = (kind: WikiNodeKind, row?: PageRow) => {
    const content = {
      body: bodyOf(row?.body),
      title: options.title ?? row?.title ?? titleFromPath(path),
    };

    if (content.body.length > maxWikiBody) {
      return Effect.fail(invalid("Wiki page is too long"));
    }

    return kind === "folder" && content.body !== ""
      ? Effect.fail(invalid("A folder has no body"))
      : Effect.succeed(content);
  };

  return yield* Db.transaction(
    Effect.gen(function* () {
      let page = yield* lockPage(workspace.id, path);
      const creates = (baseRevision ?? 0) === 0;
      let created: string | null = null;

      if (page === undefined && creates) {
        const kind = options.kind ?? "page";
        const newId = options.id ?? Bun.randomUUIDv7();
        const content = yield* contentOf(kind);

        yield* lockTree(workspace.id);
        yield* ensureParents(actor, workspace.id, path);

        const node = {
          id: newId,
          kind,
          path,
          sortKey: options.sortKey ?? null,
          workspaceId: workspace.id,
        };

        if (yield* insertNode(actor, node, content)) {
          created = newId;
        } else {
          page = yield* lockPage(workspace.id, path);
        }
      }

      if (created === null && page === undefined) {
        return yield* creates
          ? conflict("conflict", "A wiki page with this id exists")
          : notFound(`Wiki page ${path}`);
      }

      const id = created ?? page?.id ?? "";

      if (page !== undefined) {
        const current = yield* checkWrite(page, path, options);
        const next = yield* contentOf(page.kind, page);

        if (next.body === current.body && next.title === current.title) {
          return yield* selectPage(page.id);
        }

        yield* saveRevision(actor, page, { merge: true, next });
      }

      const saved = yield* selectPage(id);

      yield* Db.afterCommit(
        Effect.andThen(
          Realtime.publish(workspace.id, {
            entity: "wiki",
            id,
            page: summaryOf(saved),
            projectId: null,
          }),
          Embeddings.refreshLater("wiki", id)
        )
      );

      return saved;
    })
  );
});

export const putPage = (
  actor: Actor,
  target: Target,
  { body, ...options }: PutPage
) => writePage(actor, target, options, (current = "") => body ?? current);

const appendText = (body: string, text: string) =>
  body === "" || body.endsWith("\n") ? body + text : `${body}\n${text}`;

export const patchPage = (
  actor: Actor,
  target: Target,
  { append, ...options }: PatchPage
) =>
  writePage(actor, target, options, (body = "") =>
    append === undefined ? body : appendText(body, append)
  );

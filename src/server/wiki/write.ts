import { Effect, Schema } from "effect";
import { generateKeyBetween } from "fractional-indexing";

import type { Actor } from "~/contract/auth";
import { conflict, invalid, issueMessage, notFound } from "~/contract/errors";
import { maxWikiBody, maxWikiPath, WikiPathSchema } from "~/contract/wiki";
import type {
  MovePage,
  PatchPage,
  PutPage,
  WikiNodeKind,
  WikiPage,
  WikiPageSummary,
} from "~/contract/wiki";
import { isUuid, requireWorkspace, workspaceRole } from "~/server/access";
import { Db, sql } from "~/server/db/db";
import { Embeddings } from "~/server/integrations/openrouter";
import { Realtime } from "~/server/realtime/hub";
import { findByPath, findPageById, selectPage } from "~/server/wiki/read";

const decodePath = Schema.decodeUnknownEffect(WikiPathSchema);

const validPath = (path: string) =>
  decodePath(path).pipe(
    Effect.mapError((failure) => invalid(issueMessage(failure.issue)))
  );

const titleFromPath = (path: string) => {
  const name = (path.split("/").at(-1) ?? path).replaceAll(/[_.-]+/gu, " ");

  return name.charAt(0).toUpperCase() + name.slice(1);
};

const parentOf = (path: string) => path.split("/").slice(0, -1).join("/");

const lockTree = Effect.fn("lockTree")(function* (workspaceId: string) {
  const db = yield* Db;

  yield* db`
    select pg_advisory_xact_lock(hashtext('flint_wiki'), hashtext(${workspaceId}))
  `;
});

const lastSortKey = Effect.fn("lastSortKey")(function* (
  workspaceId: string,
  parent: string
) {
  const db = yield* Db;

  const [row] = yield* db<{ last: string | null }>`
    select max(w.sort_key) as last from wiki_pages w
    where w.workspace_id = ${workspaceId} and w.deleted_at is null
      and regexp_replace(w.path, '/?[^/]+$', '') = ${parent}
  `;

  return generateKeyBetween(row?.last ?? null, null);
});

interface Content {
  body: string;
  title: string;
}

interface NewNode {
  id: string;
  kind: WikiNodeKind;
  path: string;
  sortKey: string | null;
  workspaceId: string;
}

const insertNode = Effect.fn("insertNode")(function* (
  actor: Actor,
  node: NewNode,
  next: Content
) {
  const db = yield* Db;

  const sortKey =
    node.sortKey ?? (yield* lastSortKey(node.workspaceId, parentOf(node.path)));

  const inserted = yield* db<{ id: string }>`
    insert into wiki_pages (
      id, workspace_id, kind, path, sort_key, title, body_md, updated_by
    ) values (
      ${node.id}, ${node.workspaceId}, ${node.kind}, ${node.path}, ${sortKey},
      ${next.title}, ${next.body}, ${actor.userId}
    )
    on conflict do nothing
    returning id
  `;

  if (inserted.length === 0) {
    return false;
  }

  yield* db`
    insert into wiki_revisions (
      page_id, revision, title, body_md, author_id, via_token_id
    ) values (
      ${node.id}, 1, ${next.title}, ${next.body}, ${actor.userId},
      ${actor.tokenId ?? null}
    )
  `;

  return true;
});

const ensureParents = Effect.fn("ensureParents")(function* (
  actor: Actor,
  workspaceId: string,
  path: string
) {
  const segments = path.split("/").slice(0, -1);

  for (const [index] of segments.entries()) {
    const parent = segments.slice(0, index + 1).join("/");

    yield* insertNode(
      actor,
      {
        id: Bun.randomUUIDv7(),
        kind: "folder",
        path: parent,
        sortKey: null,
        workspaceId,
      },
      { body: "", title: titleFromPath(parent) }
    );
  }
});

interface PageRow extends Content {
  id: string;
  kind: WikiNodeKind;
  revision: number;
}

export const saveRevision = Effect.fn("saveRevision")(function* (
  actor: Actor,
  page: PageRow,
  { merge, next }: { merge: boolean; next: Content }
) {
  const db = yield* Db;
  const revision = page.revision + 1;

  yield* db`
    update wiki_pages set
      title = ${next.title}, body_md = ${next.body}, revision = ${revision},
      updated_by = ${actor.userId}, updated_at = now()
    where id = ${page.id}
  `;

  const merged = merge
    ? yield* db<{ revision: number }>`
        update wiki_revisions set
          revision = ${revision}, title = ${next.title}, body_md = ${next.body},
          updated_at = now()
        where page_id = ${page.id} and revision = ${page.revision}
          and author_id = ${actor.userId}
          and via_token_id is not distinct from ${actor.tokenId ?? null}::uuid
          and created_at > now() - interval '30 minutes'
          and updated_at > now() - interval '10 minutes'
        returning revision
      `
    : [];

  if (merged.length === 0) {
    yield* db`
      insert into wiki_revisions (
        page_id, revision, title, body_md, author_id, via_token_id
      ) values (
        ${page.id}, ${revision}, ${next.title}, ${next.body}, ${actor.userId},
        ${actor.tokenId ?? null}
      )
    `;
  }
});

const summaryOf = ({
  body: _body,
  createdAt: _createdAt,
  workspaceSlug: _workspaceSlug,
  ...summary
}: WikiPage): WikiPageSummary => summary;

export const pageChanged = (workspaceId: string, id: string) =>
  Realtime.publish(workspaceId, { entity: "wiki", id, projectId: null });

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

const trashSubtree = Effect.fn("trashSubtree")(function* (
  actor: Actor,
  page: { id: string; workspaceId: string }
) {
  yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* lockTree(page.workspaceId);

      const [root] = yield* db<{ path: string }>`
        select path from wiki_pages
        where id = ${page.id} and deleted_at is null
      `;

      if (root === undefined) {
        return yield* notFound("Wiki page");
      }

      const trashed = yield* db<{ id: string }>`
        update wiki_pages w set
          deleted_at = now(),
          deleted_by = ${actor.userId},
          deleted_with = case when w.id = ${page.id} then null else ${page.id}::uuid end
        where w.workspace_id = ${page.workspaceId} and w.deleted_at is null and (
          w.path = ${root.path}
          or starts_with(w.path, ${root.path}::text || '/')
        )
        returning w.id
      `;

      return yield* Db.afterCommit(
        Effect.forEach(trashed, ({ id }) => pageChanged(page.workspaceId, id), {
          discard: true,
        })
      );
    })
  );
});

export const deletePage = Effect.fn("deletePage")(function* (
  actor: Actor,
  slug: string,
  path: string
) {
  yield* trashSubtree(actor, yield* findByPath(actor, slug, path));
});

export const deletePageById = Effect.fn("deletePageById")(function* (
  actor: Actor,
  id: string
) {
  yield* trashSubtree(actor, yield* findPageById(actor, id));
});

const subtreeLongest = Effect.fn("subtreeLongest")(function* (
  workspaceId: string,
  path: string
) {
  const db = yield* Db;

  const [subtree] = yield* db<{ longest: number }>`
    select max(length(w.path)) as longest from wiki_pages w
    where w.workspace_id = ${workspaceId} and w.deleted_at is null and (
      w.path = ${path}
      or starts_with(w.path, ${path}::text || '/')
    )
  `;

  return subtree?.longest ?? 0;
});

const prepareMove = Effect.fn("prepareMove")(function* (
  actor: Actor,
  workspaceId: string,
  from: string,
  to: string
) {
  const db = yield* Db;

  const [taken] = yield* db<{ path: string }>`
    select w.path from wiki_pages w
    where w.workspace_id = ${workspaceId} and w.deleted_at is null and (
      w.path = ${to}
      or starts_with(w.path, ${to}::text || '/')
    )
      and not (
        w.path = ${from}
        or starts_with(w.path, ${from}::text || '/')
      )
    limit 1
  `;

  if (taken !== undefined) {
    return yield* conflict("conflict", `${taken.path} already exists`);
  }

  const longest =
    (yield* subtreeLongest(workspaceId, from)) - from.length + to.length;

  if (longest > maxWikiPath) {
    return yield* invalid(
      `A page inside would get a ${longest}-character path; paths are limited to ${maxWikiPath} characters`
    );
  }

  return yield* ensureParents(actor, workspaceId, to);
});

export const movePage = Effect.fn("movePage")(function* (
  actor: Actor,
  pageId: string,
  { path, sortKey }: MovePage
) {
  const { workspaceId } = yield* findPageById(actor, pageId);

  return yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* lockTree(workspaceId);

      const [page] = yield* db<{ path: string; sortKey: string }>`
        select path, sort_key as "sortKey" from wiki_pages
        where id = ${pageId} and deleted_at is null
        for update
      `;

      if (page === undefined) {
        return yield* notFound("Wiki page");
      }

      if (path.startsWith(`${page.path}/`)) {
        return yield* invalid("A page cannot move into its own subtree");
      }

      const moves = path !== page.path;

      if (moves) {
        yield* prepareMove(actor, workspaceId, page.path, path);
      }

      const nextKey =
        sortKey ??
        (parentOf(path) === parentOf(page.path)
          ? page.sortKey
          : yield* lastSortKey(workspaceId, parentOf(path)));

      if (moves || nextKey !== page.sortKey) {
        yield* db`
          update wiki_pages w set path = ${path} || substr(w.path, ${page.path.length + 1})
          where w.workspace_id = ${workspaceId} and w.deleted_at is null and (
            w.path = ${page.path}
            or starts_with(w.path, ${page.path}::text || '/')
          )
        `;
        yield* db`update wiki_pages set sort_key = ${nextKey} where id = ${pageId}`;
        yield* Db.afterCommit(pageChanged(workspaceId, pageId));
      }

      return yield* selectPage(pageId);
    })
  );
});

const trashedPage = "Wiki page in the trash";

export const findTrashedPage = Effect.fn("findTrashedPage")(function* (
  actor: Actor,
  id: string,
  root: boolean
) {
  const db = yield* Db;

  const [page] = isUuid(id)
    ? yield* db<{ id: string; workspaceId: string }>`
        select id, workspace_id as "workspaceId" from wiki_pages
        where id = ${id} and deleted_at is not null
          and (not ${root} or deleted_with is null)
      `
    : [];

  const role =
    page === undefined ? null : yield* workspaceRole(actor, page.workspaceId);

  if (page === undefined || role === null) {
    return yield* notFound(trashedPage);
  }

  return { ...page, role };
});

const restoredSuffix = (attempt: number) => {
  if (attempt === 1) {
    return "";
  }

  return attempt === 2 ? "-restored" : `-restored-${attempt - 1}`;
};

const freePath = Effect.fn("freePath")(function* (
  workspaceId: string,
  { inside, path }: { inside: number; path: string }
) {
  const db = yield* Db;
  const segmentStart = path.lastIndexOf("/") + 1;

  for (let attempt = 1; ; attempt += 1) {
    const suffix = restoredSuffix(attempt);
    const room = maxWikiPath - inside - suffix.length;

    if (room <= segmentStart) {
      return yield* invalid(
        `${path} is taken and a restored copy would exceed ${maxWikiPath} characters; move the page that took it first`
      );
    }

    const candidate = path.slice(0, room) + suffix;

    const [taken] = yield* db<{ path: string }>`
      select w.path from wiki_pages w
      where w.workspace_id = ${workspaceId} and w.deleted_at is null and (
        w.path = ${candidate}
        or starts_with(w.path, ${candidate}::text || '/')
      )
      limit 1
    `;

    if (taken === undefined) {
      return candidate;
    }
  }
});

export const restorePage = Effect.fn("restorePage")(function* (
  actor: Actor,
  pageId: string
) {
  const { workspaceId } = yield* findTrashedPage(actor, pageId, false);

  yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      yield* lockTree(workspaceId);

      const [node] = yield* db<{
        batch: string;
        path: string;
        sortKey: string;
      }>`
        select path, sort_key as "sortKey", coalesce(deleted_with, id) as batch
        from wiki_pages
        where id = ${pageId} and deleted_at is not null
        for update
      `;

      if (node === undefined) {
        return yield* notFound(trashedPage);
      }

      const restored = sql`
        (w.id = ${node.batch} or w.deleted_with = ${node.batch})
        and (w.path = ${node.path} or starts_with(w.path, ${node.path}::text || '/'))
      `;

      const [subtree] = yield* db<{ longest: number }>`
        select max(length(w.path)) as longest from wiki_pages w
        where ${restored}
      `;

      const path = yield* freePath(workspaceId, {
        inside: (subtree?.longest ?? node.path.length) - node.path.length,
        path: node.path,
      });

      yield* ensureParents(actor, workspaceId, path);

      const sortKey =
        path === node.path
          ? node.sortKey
          : yield* lastSortKey(workspaceId, parentOf(path));

      yield* db`
        update wiki_pages w set
          path = ${path} || substr(w.path, ${node.path.length + 1}),
          deleted_at = null, deleted_by = null, deleted_with = null
        where ${restored}
      `;
      yield* db`update wiki_pages set sort_key = ${sortKey} where id = ${pageId}`;

      return yield* Db.afterCommit(pageChanged(workspaceId, pageId));
    })
  );

  return yield* selectPage(pageId);
});

export const restoreRevision = Effect.fn("restoreRevision")(function* (
  actor: Actor,
  pageId: string,
  revision: number
) {
  const page = yield* findPageById(actor, pageId);

  return yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      const [current] = yield* db<PageRow>`
        select id, kind, title, body_md as body, revision from wiki_pages
        where id = ${page.id} and deleted_at is null
        for update
      `;

      const [target] = yield* db<Content>`
        select title, body_md as body from wiki_revisions
        where page_id = ${page.id} and revision = ${revision}
      `;

      if (current === undefined) {
        return yield* notFound("Wiki page");
      }

      if (target === undefined) {
        return yield* notFound("Revision");
      }

      if (target.body !== current.body || target.title !== current.title) {
        yield* saveRevision(actor, current, { merge: false, next: target });
        yield* Db.afterCommit(
          Effect.andThen(
            pageChanged(page.workspaceId, page.id),
            Embeddings.refreshLater("wiki", page.id)
          )
        );
      }

      return yield* selectPage(page.id);
    })
  );
});

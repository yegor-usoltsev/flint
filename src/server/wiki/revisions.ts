import { Effect } from "effect";

import type { Actor } from "~/contract/auth";
import { notFound } from "~/contract/errors";
import type { WikiNodeKind } from "~/contract/wiki";
import { Db } from "~/server/db/db";
import { Embeddings } from "~/server/integrations/openrouter";
import { findPageById, selectPage } from "~/server/wiki/read";
import { pageChanged } from "~/server/wiki/tree";
import type { Content } from "~/server/wiki/tree";

export interface PageRow extends Content {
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

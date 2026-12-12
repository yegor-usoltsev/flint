import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import type { Actor } from "~/contract/auth";
import type { IssueSummary } from "~/contract/issues";
import type {
  SearchQuery,
  SearchResults,
  WikiPageHit,
} from "~/contract/search";
import { requireWorkspace } from "~/server/access";
import { Config } from "~/server/config";
import { Db, jsonDates, sql } from "~/server/db/db";
import { withActor } from "~/server/http/actor";
import type { GroupLayer } from "~/server/http/actor";
import { Embeddings, toVector } from "~/server/integrations/openrouter";
import { escapeLike, keyPattern, summaryColumns } from "~/server/issues/read";
import { perMinute } from "~/server/limits";

const pageHitColumns = sql`
  w.id, w.path, w.title, w.updated_at as "updatedAt"
`;

const candidates = 50;
const rrfK = 60;
const maxDistance = 0.85;
const distanceWindow = 0.08;
const minSemanticLength = 3;

let allowance: ((key: string) => boolean) | undefined;

const embeddingAllowed = Effect.fn("embeddingAllowed")(function* (
  userId: string
) {
  const config = yield* Config;

  allowance ??= perMinute(() => config.searchEmbeddingsPerMinute);

  return allowance(userId);
});

interface TextRank {
  exact: boolean;
  textRank: number;
  titleMatch: boolean;
}

type IssueRow = IssueSummary & Partial<TextRank> & { distance?: number };

type PageSummary = Omit<WikiPageHit, "score">;

type PageRow = PageSummary & Partial<TextRank> & { distance?: number };

// Text matches of both kinds share one order, from an exact key down to the full-text rank, so scores compare across issues and pages.
const byText = (a: TextRank, b: TextRank) =>
  Number(b.exact) - Number(a.exact) ||
  Number(b.titleMatch) - Number(a.titleMatch) ||
  b.textRank - a.textRank;

const fuse = (ranked: { id: string }[][]) => {
  const scores = new Map<string, number>();

  for (const list of ranked) {
    for (const [rank, { id }] of list.entries()) {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (rrfK + rank + 1));
    }
  }

  return scores;
};

const best = <Hit extends { id: string }>(
  rows: Hit[],
  scores: Map<string, number>,
  limit: number
) =>
  [...new Map(rows.map((row) => [row.id, row])).values()]
    .flatMap((row) => {
      const score = scores.get(row.id);

      return score === undefined ? [] : [{ row, score }];
    })
    .toSorted((a, b) => b.score - a.score)
    .slice(0, limit);

const issueHit = ({
  distance: _distance,
  exact: _exact,
  textRank: _textRank,
  titleMatch: _titleMatch,
  ...issue
}: IssueRow) => jsonDates(issue);

const pageHit = ({
  distance: _distance,
  exact: _exact,
  textRank: _textRank,
  titleMatch: _titleMatch,
  ...page
}: PageRow) => jsonDates(page);

const embedQuery = Effect.fn("embedQuery")(function* (q: string) {
  const config = yield* Config;
  const embeddings = yield* Embeddings;

  return yield* embeddings
    .embed([q], { retry: false, timeoutMs: config.searchEmbeddingTimeoutMs })
    .pipe(
      Effect.map(([embedding]) =>
        embedding === undefined ? null : toVector(embedding)
      ),
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning(
            "Query embedding failed; searching full-text only",
            {
              err: error.cause ?? error.message,
            }
          ),
          null
        )
      )
    );
});

const nearest = <Item extends { distance: number }>(rows: Item[]) => {
  const cutoff = Math.min(
    maxDistance,
    (rows[0]?.distance ?? 0) + distanceWindow
  );

  return rows.filter(({ distance }) => distance <= cutoff);
};

interface Scope {
  depth: number;
  pattern: string;
  q: string;
  type: NonNullable<SearchQuery["type"]>;
  workspaceId: string;
}

const textIssues = Effect.fn("textIssues")(function* (scope: Scope) {
  if (scope.type === "wiki") {
    return [];
  }

  const db = yield* Db;
  const { depth, pattern, q, workspaceId } = scope;

  return yield* db<IssueSummary & TextRank>`
    select ${summaryColumns},
      lower(p.key || '-' || i.number) = lower(${q}) as exact,
      i.title ilike ${pattern} as "titleMatch",
      ts_rank(i.search, websearch_to_tsquery('english', ${q})) as "textRank"
    from issues i join projects p on p.id = i.project_id
    where p.workspace_id = ${workspaceId} and i.deleted_at is null
      and (
        lower(p.key || '-' || i.number) = lower(${q})
        or i.title ilike ${pattern}
        or i.search @@ websearch_to_tsquery('english', ${q})
      )
    order by
      lower(p.key || '-' || i.number) = lower(${q}) desc,
      i.title ilike ${pattern} desc,
      ts_rank(i.search, websearch_to_tsquery('english', ${q})) desc,
      i.updated_at desc
    limit ${depth}
  `;
});

const textPages = Effect.fn("textPages")(function* (scope: Scope) {
  if (scope.type === "issues") {
    return [];
  }

  const db = yield* Db;
  const { depth, pattern, q, workspaceId } = scope;

  return yield* db<PageSummary & TextRank>`
    select ${pageHitColumns}, false as exact,
      w.title ilike ${pattern} as "titleMatch",
      ts_rank(w.search, websearch_to_tsquery('english', ${q})) as "textRank"
    from wiki_pages w
    where w.workspace_id = ${workspaceId} and w.kind = 'page'
      and w.deleted_at is null
      and (
        w.title ilike ${pattern}
        or w.path ilike ${pattern}
        or w.search @@ websearch_to_tsquery('english', ${q})
      )
    order by
      w.title ilike ${pattern} desc,
      ts_rank(w.search, websearch_to_tsquery('english', ${q})) desc,
      w.updated_at desc
    limit ${depth}
  `;
});

const vectorIssues = Effect.fn("vectorIssues")(function* (
  scope: Scope,
  vector: string
) {
  if (scope.type === "wiki") {
    return [];
  }

  const db = yield* Db;
  const config = yield* Config;

  return yield* db<IssueSummary & { distance: number }>`
    with distances as materialized (
      select i.id, i.embedding <=> ${vector}::vector as distance
      from issues i join projects p on p.id = i.project_id
      where p.workspace_id = ${scope.workspaceId} and i.deleted_at is null
        and i.embedding_model = ${config.embeddingModel}
    ), matches as (
      select * from distances order by distance limit ${candidates}
    )
    select ${summaryColumns}, matches.distance
    from matches join issues i on i.id = matches.id
    join projects p on p.id = i.project_id
    order by matches.distance
  `;
});

const vectorPages = Effect.fn("vectorPages")(function* (
  scope: Scope,
  vector: string
) {
  if (scope.type === "issues") {
    return [];
  }

  const db = yield* Db;
  const config = yield* Config;

  return yield* db<PageSummary & { distance: number }>`
    with distances as materialized (
      select ${pageHitColumns}, w.embedding <=> ${vector}::vector as distance
      from wiki_pages w
      where w.workspace_id = ${scope.workspaceId} and w.kind = 'page'
        and w.deleted_at is null
        and w.embedding_model = ${config.embeddingModel}
    )
    select * from distances order by distance limit ${candidates}
  `;
});

export const search = Effect.fn("search")(function* (
  actor: Actor,
  slug: string,
  { limit = 20, mode = "hybrid", q, type = "all" }: SearchQuery
) {
  const workspace = yield* requireWorkspace(actor, slug);
  const pattern = `%${escapeLike(q)}%`;

  // An issue key or a query of one or two characters means nothing to the model and lands nearer unrelated rows than real matches do.
  const meaningful =
    mode === "hybrid" &&
    (yield* Embeddings).enabled() &&
    q.length >= minSemanticLength &&
    !keyPattern.test(q);

  const semantic = meaningful && (yield* embeddingAllowed(actor.userId));

  const scope: Scope = {
    pattern,
    q,
    type,
    depth: semantic ? candidates : limit,
    workspaceId: workspace.id,
  };

  const [ftsIssues, ftsPages, vector] = yield* Effect.all(
    [
      textIssues(scope),
      textPages(scope),
      semantic ? embedQuery(q) : Effect.succeed(null),
    ],
    { concurrency: "unbounded" }
  );

  const exactKey = ftsIssues.filter(({ exact }) => exact);
  const text = [...ftsIssues, ...ftsPages].toSorted(byText);

  const results = (
    scores: Map<string, number>,
    issues: IssueRow[],
    pages: PageRow[]
  ): SearchResults => ({
    issues: best(issues, scores, limit).map(({ row, score }) => ({
      ...issueHit(row),
      score,
    })),
    pages: best(pages, scores, limit).map(({ row, score }) => ({
      ...pageHit(row),
      score,
    })),
    semantic: vector !== null,
  });

  if (vector === null) {
    return results(fuse([exactKey, text]), ftsIssues, ftsPages);
  }

  const [issues, pages] = yield* Effect.all(
    [vectorIssues(scope, vector), vectorPages(scope, vector)],
    { concurrency: "unbounded" }
  );

  const lexical = new Set(text.map(({ id }) => id));
  // A single word sits as close to unrelated rows as to related ones, so text matches win when there are any.
  const lexicalOnly = !/\s/u.test(q) && lexical.size > 0;

  const meaning = [...nearest(issues), ...nearest(pages)]
    .filter(({ id }) => !lexicalOnly || lexical.has(id))
    .toSorted((a, b) => a.distance - b.distance);

  return results(
    fuse([exactKey, text, meaning]),
    [...ftsIssues, ...issues],
    [...ftsPages, ...pages]
  );
});

export const SearchHandlers: GroupLayer<"search"> = HttpApiBuilder.group(
  FlintApi,
  "search",
  (handlers) =>
    handlers.handle("search", ({ params, query }) =>
      withActor((actor) => search(actor, params.slug, query))
    )
);

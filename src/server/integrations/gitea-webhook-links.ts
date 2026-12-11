import { Effect } from "effect";

import type { GitLink } from "~/lib/api-types";
import { Db, sql } from "~/server/db/db";
import type { Repository } from "~/server/integrations/gitea-webhook-payloads";
import {
  branchUrl,
  issueKeyMatcher,
  ownerStripper,
} from "~/server/integrations/gitea-webhook-refs";

export interface IssueRef {
  id: string;
  key: string;
  projectId: string;
  workspaceId: string;
}

export interface LinkInput {
  authorLogin: string | null;
  externalId: string;
  headSha?: string | null;
  kind: GitLink["kind"];
  occurredAt: string;
  ref?: string | null;
  state: GitLink["state"];
  title: string;
  url: string;
}

export interface Outcome {
  issues: IssueRef[];
  note: string | null;
  status: "ignored" | "processed";
}

export const ignored: Outcome = { issues: [], note: null, status: "ignored" };

const loadKeyMatcher = Effect.fn("loadKeyMatcher")(function* () {
  const db = yield* Db;
  const projects = yield* db<{ key: string }>`select key from projects`;

  return issueKeyMatcher(projects.map(({ key }) => key));
});

const loadOwnerStripper = Effect.fn("loadOwnerStripper")(function* () {
  const db = yield* Db;

  const users = yield* db<{ username: string }>`
    select lower(username) as username from users
  `;

  return ownerStripper(new Set(users.map(({ username }) => username)));
});

export const linkIssues = Effect.fn("linkIssues")(function* (
  repo: Repository,
  items: { link: LinkInput; refs: string[]; texts: string[] }[]
) {
  const db = yield* Db;
  const match = yield* loadKeyMatcher();
  const stripOwner = yield* loadOwnerStripper();

  const keyed = items.map(({ link, refs, texts }) => ({
    keys: new Set([...texts, ...refs.map(stripOwner)].flatMap(match)),
    link,
  }));

  const keys = [...new Set(keyed.flatMap((item) => [...item.keys]))];

  if (keys.length === 0) {
    return [];
  }

  const issues = yield* db<IssueRef>`
    select i.id, p.key || '-' || i.number as key,
      i.project_id as "projectId", p.workspace_id as "workspaceId"
    from issues i join projects p on p.id = i.project_id
    where p.key || '-' || i.number = any(${sql.array(keys, "text")})
  `;

  const rows = keyed.flatMap(({ keys: itemKeys, link }) =>
    issues.flatMap((issue) =>
      itemKeys.has(issue.key)
        ? [
            {
              author_login: link.authorLogin,
              external_id: link.externalId,
              head_sha: link.headSha ?? null,
              id: Bun.randomUUIDv7(),
              issue_id: issue.id,
              kind: link.kind,
              occurred_at: link.occurredAt,
              ref: link.ref ?? null,
              repo_full_name: repo.full_name,
              repo_url: repo.html_url,
              state: link.state,
              title: link.title,
              url: link.url,
            },
          ]
        : []
    )
  );

  if (rows.length === 0) {
    return [];
  }

  yield* db`
    insert into git_links ${sql(rows)}
    on conflict (issue_id, kind, repo_full_name, external_id) do update set
      url = excluded.url, title = excluded.title, state = excluded.state,
      head_sha = case
        when git_links.kind = 'commit' and git_links.ref is distinct from excluded.ref
          then git_links.head_sha
        else coalesce(excluded.head_sha, git_links.head_sha)
      end,
      ref = coalesce(git_links.ref, excluded.ref),
      author_login = coalesce(excluded.author_login, git_links.author_login),
      occurred_at = excluded.occurred_at, updated_at = now()
    where excluded.occurred_at >= git_links.occurred_at
  `;

  const linked = new Set(rows.map((row) => row.issue_id));

  return issues.filter((issue) => linked.has(issue.id));
});

export const branchLink = (
  repo: Repository,
  branch: string,
  authorLogin: string | null
): LinkInput => ({
  authorLogin,
  externalId: branch,
  kind: "branch",
  occurredAt: new Date().toISOString(),
  state: null,
  title: branch,
  url: branchUrl(repo.html_url, branch),
});

export const deleteBranch = Effect.fn("deleteBranch")(function* (
  repo: Repository,
  branch: string,
  head: string | null
) {
  const db = yield* Db;

  const issues = yield* db<IssueRef>`
    update git_links g set state = 'deleted', updated_at = now(),
      head_sha = coalesce(${head}, (
        select c.head_sha from git_links c
        where c.kind = 'commit' and c.repo_full_name = ${repo.full_name}
          and c.ref = ${branch} and c.head_sha is not null
        order by (
          select max(h.occurred_at) from git_links h
          where h.kind = 'commit' and h.repo_full_name = c.repo_full_name
            and h.external_id = c.head_sha
        ) desc nulls last
        limit 1
      ))
    from issues i join projects p on p.id = i.project_id
    where g.issue_id = i.id and g.kind = 'branch'
      and g.repo_full_name = ${repo.full_name} and g.external_id = ${branch}
    returning i.id, p.key || '-' || i.number as key,
      i.project_id as "projectId", p.workspace_id as "workspaceId"
  `;

  return { issues, note: null, status: "processed" } satisfies Outcome;
});

const commitTime = Effect.fn("commitTime")(function* (
  repo: Repository,
  sha: string
) {
  const db = yield* Db;

  const [row] = yield* db<{ at: Date | null }>`
    select max(occurred_at) as at from git_links
    where kind = 'commit' and repo_full_name = ${repo.full_name}
      and external_id = ${sha}
  `;

  return row?.at ?? null;
});

export const staleHead = Effect.fn("staleHead")(function* (
  repo: Repository,
  branch: string,
  incoming: { after: string; at: string | null; before: string | null }
) {
  const db = yield* Db;

  const [stored] = yield* db<{ at: Date | null; head: string }>`
    select g.head_sha as head, (
      select max(c.occurred_at) from git_links c
      where c.kind = 'commit' and c.repo_full_name = g.repo_full_name
        and c.external_id = g.head_sha
    ) as at
    from git_links g
    where g.kind = 'commit' and g.repo_full_name = ${repo.full_name}
      and g.ref = ${branch} and g.head_sha is not null
    order by at desc nulls last
    limit 1
  `;

  if (
    stored?.at === undefined ||
    stored.at === null ||
    stored.head === incoming.after ||
    stored.head === incoming.before
  ) {
    return null;
  }

  const at =
    incoming.at === null
      ? yield* commitTime(repo, incoming.after)
      : new Date(incoming.at);

  return at !== null && at < stored.at ? stored.head : null;
});

export const keepsBranchState = Effect.fn("keepsBranchState")(function* (
  repo: Repository,
  branch: string,
  { head, stale }: { head: string; stale: boolean }
) {
  const db = yield* Db;

  const [row] = yield* db<{ deletedHere: boolean | null; links: number }>`
    select count(*)::int as links,
      bool_or(state = 'deleted' and head_sha = ${head}) as "deletedHere"
    from git_links
    where kind = 'branch' and repo_full_name = ${repo.full_name}
      and external_id = ${branch}
  `;

  return (row?.links ?? 0) > 0 && (stale || row?.deletedHere === true);
});

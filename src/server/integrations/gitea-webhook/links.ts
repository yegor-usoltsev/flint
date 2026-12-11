import { Effect } from "effect";

import type { GitLink } from "~/lib/api-types";
import { Db, sql } from "~/server/db/db";
import type { Repository } from "~/server/integrations/gitea-webhook/payloads";
import {
  branchUrl,
  issueKeyMatcher,
  ownerStripper,
} from "~/server/integrations/gitea-webhook/refs";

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
      ref = case
        when git_links.ref is null or git_links.kind <> 'commit'
          then coalesce(git_links.ref, excluded.ref)
        when (
          not exists (
            select 1 from git_branch_moves m
            where m.repo_full_name = excluded.repo_full_name
              and m.branch = excluded.ref and m.after = excluded.external_id
          ),
          excluded.ref
        ) < (
          not exists (
            select 1 from git_branch_moves m
            where m.repo_full_name = git_links.repo_full_name
              and m.branch = git_links.ref and m.after = git_links.external_id
          ),
          git_links.ref
        ) then excluded.ref
        else git_links.ref
      end,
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

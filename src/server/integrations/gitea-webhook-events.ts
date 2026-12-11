import { Effect } from "effect";

import { Db, sql } from "~/server/db/db";
import {
  branchLink,
  deleteBranch,
  ignored,
  keepsBranchState,
  linkIssues,
  staleHead,
} from "~/server/integrations/gitea-webhook-links";
import type {
  IssueRef,
  LinkInput,
  Outcome,
} from "~/server/integrations/gitea-webhook-links";
import {
  parse,
  PullRequestSchema,
  PushSchema,
  RefSchema,
  StatusSchema,
} from "~/server/integrations/gitea-webhook-payloads";
import type { Repository } from "~/server/integrations/gitea-webhook-payloads";
import { pullRequestState } from "~/server/integrations/gitea-webhook-refs";

const handlePush = Effect.fn("handlePush")(function* (
  push: typeof PushSchema.Type
) {
  const db = yield* Db;

  if (!push.ref.startsWith("refs/heads/")) {
    return ignored;
  }

  const branch = push.ref.slice("refs/heads/".length);

  if (/^0+$/u.test(push.after)) {
    return yield* deleteBranch(push.repository, branch, push.before ?? null);
  }

  const pushed = push.commits ?? [];

  const stale = yield* staleHead(push.repository, branch, {
    after: push.after,
    at:
      push.head_commit?.timestamp ??
      pushed.find((commit) => commit.id === push.after)?.timestamp ??
      null,
    before: push.before ?? null,
  });

  const head = stale ?? push.after;

  const keepBranch = yield* keepsBranchState(push.repository, branch, {
    head: push.after,
    stale: stale !== null,
  });

  const commits = pushed.map((commit) => ({
    link: {
      authorLogin:
        commit.author.username === undefined || commit.author.username === ""
          ? null
          : commit.author.username,
      externalId: commit.id,
      headSha: head,
      kind: "commit" as const,
      occurredAt: commit.timestamp,
      ref: branch,
      state: null,
      title: commit.message.split("\n", 1)[0] ?? "",
      url: commit.url,
    },
    refs: [branch],
    texts: [commit.message],
  }));

  const moved =
    stale === null
      ? yield* db<IssueRef>`
          update git_links g set head_sha = ${push.after}, updated_at = now()
          from issues i join projects p on p.id = i.project_id
          where g.issue_id = i.id and g.kind = 'commit'
            and g.repo_full_name = ${push.repository.full_name}
            and g.ref = ${branch}
            and g.head_sha is distinct from ${push.after}
          returning i.id, p.key || '-' || i.number as key,
            i.project_id as "projectId", p.workspace_id as "workspaceId"
        `
      : [];

  const issues = yield* linkIssues(push.repository, [
    ...(keepBranch
      ? []
      : [
          {
            link: branchLink(
              push.repository,
              branch,
              push.pusher?.login ?? null
            ),
            refs: [branch],
            texts: [],
          },
        ]),
    ...commits,
  ]);

  const skipped = (push.total_commits ?? 0) - pushed.length;

  return {
    issues: [...issues, ...moved],
    note: skipped > 0 ? `${skipped} commits not scanned` : null,
    status: "processed",
  } satisfies Outcome;
});

const handlePullRequest = Effect.fn("handlePullRequest")(function* ({
  number,
  pull_request: pr,
  repository,
}: typeof PullRequestSchema.Type) {
  const db = yield* Db;

  const link: LinkInput = {
    authorLogin: pr.user.login,
    externalId: String(number),
    headSha: pr.head.sha,
    kind: "pull_request",
    occurredAt: pr.updated_at,
    state: pullRequestState(pr),
    title: pr.title,
    url: pr.html_url,
  };

  const newest = yield* db<{ number: string }>`
    insert into pull_request_snapshots (repo_full_name, number, updated_at)
    values (${repository.full_name}, ${link.externalId}, ${link.occurredAt})
    on conflict (repo_full_name, number) do update
      set updated_at = excluded.updated_at
      where excluded.updated_at >= pull_request_snapshots.updated_at
    returning number
  `;

  if (newest.length === 0) {
    return { issues: [], note: null, status: "processed" } satisfies Outcome;
  }

  const linked = yield* linkIssues(repository, [
    { link, refs: [pr.head.ref], texts: [pr.title, pr.body ?? ""] },
  ]);

  const unlinked = yield* db<IssueRef>`
    delete from git_links g
    using issues i join projects p on p.id = i.project_id
    where g.issue_id = i.id and g.kind = 'pull_request'
      and g.repo_full_name = ${repository.full_name}
      and g.external_id = ${link.externalId}
      and g.issue_id <> all(${sql.array(
        linked.map((issue) => issue.id),
        "uuid"
      )})
    returning i.id, p.key || '-' || i.number as key,
      i.project_id as "projectId", p.workspace_id as "workspaceId"
  `;

  return {
    issues: [...linked, ...unlinked],
    note: null,
    status: "processed",
  } satisfies Outcome;
});

const handleStatus = Effect.fn("handleStatus")(function* (
  status: typeof StatusSchema.Type
) {
  const db = yield* Db;
  const repo = status.repository.full_name;

  const stored = yield* db<{ sha: string }>`
    insert into commit_statuses (
      repo_full_name, sha, context, state, target_url, description,
      updated_at, gitea_id
    ) values (
      ${repo}, ${status.sha}, ${status.context}, ${status.state},
      ${status.target_url ?? ""}, ${status.description ?? ""}, ${status.updated_at},
      ${status.id}
    )
    on conflict (repo_full_name, sha, context) do update set
      state = excluded.state, target_url = excluded.target_url,
      description = excluded.description, updated_at = excluded.updated_at,
      gitea_id = excluded.gitea_id
    where excluded.gitea_id > commit_statuses.gitea_id
    returning sha
  `;

  if (stored.length === 0) {
    return ignored;
  }

  const issues = yield* db<IssueRef>`
    select distinct i.id, p.key || '-' || i.number as key,
      i.project_id as "projectId", p.workspace_id as "workspaceId"
    from git_links g
    join issues i on i.id = g.issue_id
    join projects p on p.id = i.project_id
    where g.repo_full_name = ${repo} and (
      (g.kind = 'commit' and ${status.sha} in (g.external_id, g.head_sha))
      or (g.kind = 'pull_request' and g.head_sha = ${status.sha})
    )
  `;

  return { issues, note: null, status: "processed" } satisfies Outcome;
});

const lockRepository = (repository: Repository) =>
  Effect.flatMap(
    Db,
    (db) =>
      db`select pg_advisory_xact_lock(hashtextextended('gitea:' || ${repository.full_name}, 0))`
  );

export const processEvent = Effect.fn("processEvent")(function* (
  event: string,
  payload: string
) {
  if (event === "push") {
    const push = yield* parse(PushSchema)(payload);

    yield* lockRepository(push.repository);

    return yield* handlePush(push);
  }

  if (event === "pull_request") {
    const pullRequest = yield* parse(PullRequestSchema)(payload);

    yield* lockRepository(pullRequest.repository);

    return yield* handlePullRequest(pullRequest);
  }

  if (event === "status") {
    const status = yield* parse(StatusSchema)(payload);

    yield* lockRepository(status.repository);

    return yield* handleStatus(status);
  }

  if (event !== "create" && event !== "delete") {
    return ignored;
  }

  const ref = yield* parse(RefSchema)(payload);

  if (ref.ref_type !== "branch") {
    return ignored;
  }

  yield* lockRepository(ref.repository);

  if (event === "delete") {
    return yield* deleteBranch(ref.repository, ref.ref, null);
  }

  const keepBranch =
    ref.sha !== undefined &&
    (yield* keepsBranchState(ref.repository, ref.ref, {
      head: ref.sha,
      stale:
        (yield* staleHead(ref.repository, ref.ref, {
          after: ref.sha,
          at: null,
          before: null,
        })) !== null,
    }));

  const issues = keepBranch
    ? []
    : yield* linkIssues(ref.repository, [
        {
          link: branchLink(ref.repository, ref.ref, ref.sender?.login ?? null),
          refs: [ref.ref],
          texts: [],
        },
      ]);

  return { issues, note: null, status: "processed" } satisfies Outcome;
});

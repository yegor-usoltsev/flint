import { Effect } from "effect";

import { Db, sql } from "~/server/db/db";
import type { IssueRef } from "~/server/integrations/gitea-webhook/links";
import type { Repository } from "~/server/integrations/gitea-webhook/payloads";

export interface BranchMove {
  readonly after: string;
  readonly before: string;
}

export interface BranchState {
  readonly deleted: boolean;
  readonly head: string | null;
}

export interface BranchCounts {
  readonly creations: number;
  readonly deletions: number;
}

export const branchState = (
  moves: readonly BranchMove[],
  { creations, deletions }: BranchCounts,
  newer: (left: string, right: string) => boolean
): BranchState => {
  const starts = new Set(
    moves.flatMap(({ after, before }) => (before === "" ? [after] : []))
  );

  const moved = new Set(
    moves.flatMap(({ before }) => (before === "" ? [] : [before]))
  );

  const tips = [
    ...new Set(moves.flatMap(({ after }) => (moved.has(after) ? [] : [after]))),
  ];

  const lives = Math.max(creations, starts.size, moves.length > 0 ? 1 : 0);
  let head: string | null = null;

  for (const tip of tips) {
    if (head === null || newer(tip, head)) {
      head = tip;
    }
  }

  return { deleted: deletions > 0 && deletions >= lives, head };
};

const zero = /^0+$/u;

export const recordMove = Effect.fn("recordMove")(function* (
  repo: Repository,
  branch: string,
  move: { readonly after: string; readonly before: string | null }
) {
  const db = yield* Db;

  const before =
    move.before === null || zero.test(move.before) ? "" : move.before;

  yield* db`
    insert into git_branch_moves (repo_full_name, branch, before, after)
    values (${repo.full_name}, ${branch}, ${before}, ${move.after})
    on conflict do nothing
  `;
});

const count = (column: "creations" | "deletions") =>
  Effect.fn("countBranchEvent")(function* (repo: Repository, branch: string) {
    const db = yield* Db;

    yield* db`
      insert into git_branch_counts (repo_full_name, branch, ${sql(column)})
      values (${repo.full_name}, ${branch}, 1)
      on conflict (repo_full_name, branch) do update
      set ${sql(column)} = git_branch_counts.${sql(column)} + 1
    `;
  });

export const recordCreation = count("creations");

export const recordDeletion = count("deletions");

export const settleBranch = Effect.fn("settleBranch")(function* (
  repo: Repository,
  branch: string
) {
  const db = yield* Db;

  const moves = yield* db<BranchMove>`
    select before, after from git_branch_moves
    where repo_full_name = ${repo.full_name} and branch = ${branch}
    order by before, after
  `;

  const [counts] = yield* db<BranchCounts>`
    select creations, deletions from git_branch_counts
    where repo_full_name = ${repo.full_name} and branch = ${branch}
  `;

  const times = yield* db<{ at: Date; sha: string }>`
    select external_id as sha, max(occurred_at) as at from git_links
    where kind = 'commit' and repo_full_name = ${repo.full_name}
      and external_id = any(${sql.array(
        moves.map(({ after }) => after),
        "text"
      )})
    group by external_id
  `;

  const at = new Map(times.map(({ at: time, sha }) => [sha, time.getTime()]));

  const newer = (left: string, right: string) => {
    const [leftAt, rightAt] = [at.get(left) ?? 0, at.get(right) ?? 0];

    return leftAt === rightAt ? left > right : leftAt > rightAt;
  };

  const { deleted, head } = branchState(
    moves,
    counts ?? { creations: 0, deletions: 0 },
    newer
  );

  return yield* db<IssueRef>`
    update git_links g set
      head_sha = case
        when g.kind = 'commit' or ${deleted} then coalesce(${head}, g.head_sha)
        else g.head_sha
      end,
      state = case
        when g.kind = 'branch' then case when ${deleted} then 'deleted' end
        else g.state
      end,
      updated_at = now()
    from issues i join projects p on p.id = i.project_id
    where g.issue_id = i.id and g.repo_full_name = ${repo.full_name}
      and (
        (g.kind = 'commit' and g.ref = ${branch})
        or (g.kind = 'branch' and g.external_id = ${branch})
      )
      and (
        g.head_sha is distinct from (case
          when g.kind = 'commit' or ${deleted} then coalesce(${head}, g.head_sha)
          else g.head_sha
        end)
        or (g.kind = 'branch'
          and g.state is distinct from (case when ${deleted} then 'deleted' end))
      )
    returning i.id, p.key || '-' || i.number as key,
      i.project_id as "projectId", p.workspace_id as "workspaceId"
  `;
});

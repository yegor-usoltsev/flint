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

const acyclic = (moves: readonly BranchMove[]) => {
  const next = Map.groupBy(
    moves.filter(({ before }) => before !== ""),
    ({ before }) => before
  );

  const done = new Set<string>();
  const open = new Set<string>();

  const visit = (sha: string): boolean => {
    if (done.has(sha)) {
      return true;
    }

    if (open.has(sha)) {
      return false;
    }

    open.add(sha);

    const ok = (next.get(sha) ?? []).every(({ after }) => visit(after));

    open.delete(sha);
    done.add(sha);

    return ok;
  };

  return [...next.keys()].every(visit);
};

const provenHead = (
  moves: readonly BranchMove[],
  starts: ReadonlySet<string>,
  lives: number
) => {
  const edges = moves.filter(({ before }) => before !== "");
  const moved = new Set(edges.map(({ before }) => before));

  const tips = [
    ...new Set(moves.flatMap(({ after }) => (moved.has(after) ? [] : [after]))),
  ];

  const [tip] = tips;

  if (tip === undefined || tips.length > 1) {
    return null;
  }

  if (edges.length === 0) {
    return starts.size === 1 ? tip : null;
  }

  if (lives === 1) {
    return tip;
  }

  const restored = lives === 2 && starts.size === 2 && starts.has(tip);

  return restored && acyclic(moves) ? tip : null;
};

export const branchState = (
  moves: readonly BranchMove[],
  { creations, deletions }: BranchCounts
): BranchState => {
  const starts = new Set(
    moves.flatMap(({ after, before }) => (before === "" ? [after] : []))
  );

  const lives = Math.max(creations, starts.size, moves.length > 0 ? 1 : 0);

  return {
    deleted: deletions > 0 && deletions >= lives,
    head: provenHead(moves, starts, lives),
  };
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

  const { deleted, head } = branchState(
    moves,
    counts ?? { creations: 0, deletions: 0 }
  );

  const known = moves.length > 0;

  return yield* db<IssueRef>`
    update git_links g set
      head_sha = case
        when ${known} then ${head}::text
        else coalesce(${head}::text, g.head_sha)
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
          when ${known} then ${head}::text
          else coalesce(${head}::text, g.head_sha)
        end)
        or (g.kind = 'branch'
          and g.state is distinct from (case when ${deleted} then 'deleted' end))
      )
    returning i.id, p.key || '-' || i.number as key,
      i.project_id as "projectId", p.workspace_id as "workspaceId"
  `;
});

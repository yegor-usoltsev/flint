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
  readonly blindCreations: number;
  readonly creations: number;
  readonly deletions: number;
}

const acyclic = (moves: readonly BranchMove[]) => {
  const edges = new Map<string, Set<string>>();
  const incoming = new Map<string, number>();

  for (const { after, before } of moves) {
    if (before !== "") {
      const targets = edges.get(before) ?? new Set<string>();

      if (!targets.has(after)) {
        targets.add(after);
        incoming.set(after, (incoming.get(after) ?? 0) + 1);
      }

      edges.set(before, targets);
      incoming.set(before, incoming.get(before) ?? 0);
    }
  }

  const ready = [...incoming].flatMap(([sha, count]) =>
    count === 0 ? [sha] : []
  );

  let removed = 0;

  for (let sha = ready.pop(); sha !== undefined; sha = ready.pop()) {
    removed += 1;

    for (const after of edges.get(sha) ?? []) {
      const left = (incoming.get(after) ?? 0) - 1;

      incoming.set(after, left);

      if (left === 0) {
        ready.push(after);
      }
    }
  }

  return removed === incoming.size;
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

// Gitea delivers webhooks late, twice and out of order, so the state follows from everything recorded, never from the delivery at hand.
export const branchState = (
  moves: readonly BranchMove[],
  { blindCreations, creations, deletions }: BranchCounts
): BranchState => {
  const starts = new Set(
    moves.flatMap(({ after, before }) => (before === "" ? [after] : []))
  );

  const lives = Math.max(creations, starts.size, moves.length > 0 ? 1 : 0);

  return {
    deleted: deletions > 0 && deletions >= lives,
    head:
      blindCreations > 0 && starts.size < creations
        ? null
        : provenHead(moves, starts, lives),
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
  Effect.fnUntraced(function* (
    repo: Repository,
    branch: string,
    unseen: number
  ) {
    const db = yield* Db;

    yield* db`
      insert into git_branch_counts (
        repo_full_name, branch, ${sql(column)}, blind_creations
      )
      values (${repo.full_name}, ${branch}, 1, ${unseen})
      on conflict (repo_full_name, branch) do update
      set ${sql(column)} = git_branch_counts.${sql(column)} + 1,
        blind_creations = git_branch_counts.blind_creations + ${unseen}
    `;
  });

const countCreation = count("creations");
const countDeletion = count("deletions");

export const recordCreation = (
  repo: Repository,
  branch: string,
  sha: string | undefined
) => countCreation(repo, branch, sha === undefined ? 1 : 0);

export const recordDeletion = (repo: Repository, branch: string) =>
  countDeletion(repo, branch, 0);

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
    select creations, deletions, blind_creations as "blindCreations"
    from git_branch_counts
    where repo_full_name = ${repo.full_name} and branch = ${branch}
  `;

  const { deleted, head } = branchState(
    moves,
    counts ?? { blindCreations: 0, creations: 0, deletions: 0 }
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

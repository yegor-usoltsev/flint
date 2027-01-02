import { Effect } from "effect";

import type { Actor } from "~/contract/auth";
import { notFound } from "~/contract/errors";
import { maxIssueLimit } from "~/contract/issues";
import type {
  Issue,
  IssueCountsQuery,
  IssueEvent,
  IssueListQuery,
  IssueSummary,
  StatusCount,
} from "~/contract/issues";
import type { Role } from "~/contract/schemas";
import {
  findProject,
  isUuid,
  requireWorkspace,
  userRef,
  workspaceRole,
} from "~/server/access";
import { Db, jsonDates, sql } from "~/server/db/db";

const linkSha = sql`
  case g.kind when 'commit' then g.external_id
    when 'pull_request' then g.head_sha end
`;

const workSha = sql`
  case g.kind
    when 'commit' then case when g.ref is null then g.external_id else g.head_sha end
    when 'pull_request' then g.head_sha
  end
`;

// oxlint-disable-next-line typescript/promise-function-async -- Returns an unexecuted Bun SQL fragment, which is thenable.
const stateAt = (sha: typeof linkSha) => sql`
  (
    select s.state from commit_statuses s
    where s.repo_full_name = g.repo_full_name and s.sha = ${sha}
    order by array_position(
      array['error', 'failure', 'warning', 'pending', 'success', 'skipped'],
      s.state
    )
    limit 1
  )
`;

const linkState = stateAt(linkSha);

const isBlocked = sql`
  (
    i.completed_at is null and i.canceled_at is null and exists (
      select 1 from issue_blockers b join issues r on r.id = b.blocker_id
      where b.issue_id = i.id and r.deleted_at is null
        and r.completed_at is null and r.canceled_at is null
    )
  )
`;

export const summaryColumns = sql`
  i.id, p.key || '-' || i.number as key, i.number,
  i.project_id as "projectId", i.title, i.status_id as "statusId",
  i.priority, i.assignee_id as "assigneeId", i.creator_id as "creatorId",
  array(
    select label_id::text from issue_labels l
    where l.issue_id = i.id order by label_id
  ) as "labelIds",
  i.sort_key as "sortKey", i.checklist_done as "checklistDone",
  i.checklist_total as "checklistTotal", i.completed_at as "completedAt",
  i.canceled_at as "canceledAt", i.created_at as "createdAt",
  i.updated_at as "updatedAt", i.version, ${isBlocked} as blocked,
  (
    select g.state from git_links g
    where g.issue_id = i.id and g.kind = 'pull_request'
    order by array_position(array['open', 'draft', 'merged', 'closed'], g.state)
    limit 1
  ) as "pullRequestState",
  (
    select ${stateAt(workSha)} from git_links g
    where g.issue_id = i.id and ${workSha} is not null
    order by g.kind = 'pull_request' desc,
      array_position(array['open', 'draft', 'merged', 'closed'], g.state),
      g.occurred_at desc
    limit 1
  ) as "ciState"
`;

// oxlint-disable-next-line typescript/promise-function-async -- Returns an unexecuted Bun SQL fragment, which is thenable.
const relatedIssues = (condition: typeof isBlocked) => sql`
  coalesce((
    select json_agg(json_build_object(
      'id', r.id, 'key', rp.key || '-' || r.number,
      'projectId', r.project_id, 'title', r.title,
      'status', json_build_object(
        'category', rs.category, 'color', rs.color, 'name', rs.name
      )
    ) order by rp.key, r.number)
    from issues r
    join projects rp on rp.id = r.project_id
    join statuses rs on rs.id = r.status_id
    where r.deleted_at is null and ${condition}
  ), '[]')
`;

const relations = sql`
  json_build_object(
    'blockedBy', ${relatedIssues(sql`r.id in (
      select blocker_id from issue_blockers where issue_id = i.id
    )`)},
    'blocks', ${relatedIssues(sql`r.id in (
      select issue_id from issue_blockers where blocker_id = i.id
    )`)},
    'children', ${relatedIssues(sql`r.parent_id = i.id`)},
    'parent', (${relatedIssues(sql`r.id = i.parent_id`)}) -> 0
  )
`;

export const selectIssue = Effect.fnUntraced(function* (id: string) {
  const db = yield* Db;

  const [issue] = yield* db<Issue>`
    select ${summaryColumns}, i.description_md as description,
      i.deleted_at as "deletedAt", ${relations} as relations,
      coalesce((
        select json_agg(json_build_object(
          'id', g.id, 'kind', g.kind, 'repo', g.repo_full_name,
          'repoUrl', g.repo_url, 'externalId', g.external_id, 'url', g.url,
          'title', g.title, 'state', g.state, 'authorLogin', g.author_login,
          'occurredAt', g.occurred_at, 'headSha', g.head_sha,
          'ciState', ${linkState},
          'checks', coalesce((
            select json_agg(json_build_object(
              'context', s.context, 'state', s.state,
              'targetUrl', s.target_url, 'description', s.description,
              'updatedAt', s.updated_at
            ) order by s.context)
            from commit_statuses s
            where s.repo_full_name = g.repo_full_name and s.sha = ${linkSha}
          ), '[]')
        ) order by
          array_position(array['pull_request', 'branch', 'commit'], g.kind),
          g.occurred_at desc, g.id
        )
        from git_links g where g.issue_id = i.id
      ), '[]') as links
    from issues i join projects p on p.id = i.project_id
    where i.id = ${id}
  `;

  if (issue === undefined) {
    return yield* notFound("Issue");
  }

  return jsonDates(issue);
});

export interface IssueRef {
  id: string;
  projectId: string;
  role: Role;
  workspaceId: string;
}

export const keyPattern =
  /^(?<project>[A-Za-z][A-Za-z0-9]{1,4})-(?<number>\d{1,9})$/u;

export const findIssue = Effect.fnUntraced(function* (
  actor: Actor,
  key: string
) {
  const db = yield* Db;
  const match = keyPattern.exec(key)?.groups;

  const [issue] =
    match === undefined
      ? []
      : yield* db<Omit<IssueRef, "role">>`
          select i.id, i.project_id as "projectId",
            p.workspace_id as "workspaceId"
          from issues i join projects p on p.id = i.project_id
          where p.key = ${match["project"]?.toUpperCase()}
            and i.number = ${Number(match["number"])}
        `;

  const role =
    issue === undefined ? null : yield* workspaceRole(actor, issue.workspaceId);

  if (issue === undefined || role === null) {
    return yield* notFound(`Issue ${key.toUpperCase()}`);
  }

  return { ...issue, role } satisfies IssueRef;
});

export const getIssue = Effect.fn("getIssue")(function* (
  actor: Actor,
  key: string
) {
  const issue = yield* findIssue(actor, key);

  return yield* selectIssue(issue.id);
});

export const listIssueEvents = Effect.fn("listIssueEvents")(function* (
  actor: Actor,
  key: string
) {
  const issue = yield* findIssue(actor, key);
  const db = yield* Db;

  const events = yield* db<IssueEvent>`
    select e.id, e.kind, e.from_value as "fromValue", e.to_value as "toValue",
      e.created_at as "createdAt", e.via_token_id is not null as "viaApi",
      e.via_jev as "viaJev",
      case when u.id is null then null else ${userRef} end as actor
    from issue_events e
    left join users u on u.id = e.actor_id
    where e.issue_id = ${issue.id}
    order by e.created_at, e.id
  `;

  return events.map(jsonDates);
});

export const escapeLike = (text: string) => text.replaceAll(/[\\%_]/gu, "\\$&");

interface Filters {
  assignee: string[];
  blocked: boolean | undefined;
  label: string[];
  priority: number[];
  q: string;
  status: string[];
}

interface ListQuery extends Filters {
  closed: boolean;
  limit: number | undefined;
  offset: number;
}

const lower = (values: readonly string[] = []) =>
  values.map((value) => value.trim().toLowerCase());

const filtersOf = (query: IssueCountsQuery): Filters => ({
  assignee: lower(query.assignee),
  blocked: query.blocked,
  label: lower(query.label),
  priority: [...(query.priority ?? [])],
  q: query.q ?? "",
  status: lower(query.status),
});

const listQueryOf = (query: IssueListQuery): ListQuery => ({
  ...filtersOf(query),
  closed: query.closed ?? false,
  limit: query.limit,
  offset: query.offset ?? 0,
});

// oxlint-disable-next-line typescript/promise-function-async -- Returns an unexecuted Bun SQL fragment, which is thenable.
const issueFilters = (actor: Actor, query: Filters) => {
  const assignees = query.assignee.map((value) => value.replace(/^@/u, ""));
  const names = assignees.filter((value) => value !== "me");

  const ids = [
    ...(assignees.includes("me") ? [actor.userId] : []),
    ...names.filter((name) => isUuid(name)),
  ];

  const unassigned = assignees.includes("none")
    ? sql`or i.assignee_id is null`
    : sql``;

  return sql`
    ${
      query.status.length === 0
        ? sql``
        : sql`and (
            s.id::text = any(${sql.array(query.status, "text")})
            or lower(s.name) = any(${sql.array(query.status, "text")})
          )`
    }
    ${
      query.priority.length === 0
        ? sql``
        : sql`and i.priority = any(${sql.array(query.priority, "int2")})`
    }
    ${
      assignees.length === 0
        ? sql``
        : sql`and (
            i.assignee_id = any(${sql.array(ids, "uuid")} || array(
              select id from users
              where lower(username) = any(${sql.array(names, "text")})
            ))
            ${unassigned}
          )`
    }
    ${
      query.label.length === 0
        ? sql``
        : sql`and exists (
            select 1 from issue_labels il join labels l on l.id = il.label_id
            where il.issue_id = i.id and (
              l.id::text = any(${sql.array(query.label, "text")})
              or lower(l.name) = any(${sql.array(query.label, "text")})
            )
          )`
    }
    ${query.blocked === undefined ? sql`` : sql`and ${isBlocked} = ${query.blocked}`}
    ${
      query.q === ""
        ? sql``
        : sql`and (
            i.title ilike ${`%${escapeLike(query.q)}%`}
            or (p.key || '-' || i.number) ilike ${`%${escapeLike(query.q)}%`}
            or i.search @@ websearch_to_tsquery('english', ${query.q})
          )`
    }
  `;
};

type IssueScope = { projectId: string } | { workspaceId: string };

// oxlint-disable-next-line typescript/promise-function-async -- Returns an unexecuted Bun SQL fragment, which is thenable.
const matchingIssues = (
  actor: Actor,
  scope: IssueScope,
  query: ListQuery
) => sql`
  from issues i
  join projects p on p.id = i.project_id
  join statuses s on s.id = i.status_id
  where ${
    "projectId" in scope
      ? sql`i.project_id = ${scope.projectId}`
      : sql`p.workspace_id = ${scope.workspaceId}`
  }
    and i.deleted_at is null
    ${issueFilters(actor, query)}
    and ${
      query.closed
        ? sql`s.category in ('completed', 'canceled')`
        : sql`(
            s.category not in ('completed', 'canceled')
            or coalesce(i.completed_at, i.canceled_at)
              > now() - interval '14 days'
          )`
    }
`;

const summaryOf = (row: IssueSummary & { total: number }) => {
  const issue = jsonDates(row);

  Reflect.deleteProperty(issue, "total");

  return issue;
};

const listIssues = Effect.fnUntraced(function* (
  actor: Actor,
  scope: IssueScope,
  query: ListQuery
) {
  const db = yield* Db;
  const { closed } = query;

  const rows = yield* db<IssueSummary & { total: number }>`
    with matched as (
      select i.id, count(*) over ()::int as total,
        array_position(
          array['started', 'unstarted', 'backlog', 'completed', 'canceled'],
          s.category
        ) as category,
        s.position, p.key, i.sort_key,
        ${
          query.q === ""
            ? sql`false as exact, false as named,`
            : sql`lower(p.key || '-' || i.number) = lower(${query.q}) as exact,
              (
                i.title ilike ${`%${escapeLike(query.q)}%`}
                or (p.key || '-' || i.number) ilike ${`%${escapeLike(query.q)}%`}
              ) as named,`
        }
        coalesce(i.completed_at, i.canceled_at) as closed_at
        ${
          closed
            ? sql``
            : sql`, row_number() over (
                partition by i.status_id
                order by coalesce(i.completed_at, i.canceled_at) desc nulls last,
                  i.sort_key, i.id
              ) as place`
        }
      ${matchingIssues(actor, scope, query)}
    ),
    page as (
      select * from matched
      order by exact desc, named desc, ${
        closed
          ? sql`closed_at desc, id desc`
          : sql`place, category, position, key, id`
      }
      limit ${query.limit ?? (closed ? 50 : maxIssueLimit)}
      offset ${query.offset}
    )
    select ${summaryColumns}, page.total
    from page
    join issues i on i.id = page.id
    join projects p on p.id = i.project_id
    order by ${
      closed
        ? sql`page.closed_at desc, page.id desc`
        : sql`page.category, page.position, page.key,
            page.closed_at desc nulls last, page.sort_key, page.id`
    }
  `;

  const [first] = rows;

  if (first !== undefined || query.offset === 0) {
    return {
      issues: rows.map(summaryOf),
      total: first?.total ?? 0,
    };
  }

  const [count] = yield* db<{ total: number }>`
    select count(*)::int as total ${matchingIssues(actor, scope, query)}
  `;

  return { issues: [], total: count?.total ?? 0 };
});

export const listProjectIssues = Effect.fn("listProjectIssues")(function* (
  actor: Actor,
  key: string,
  query: IssueListQuery
) {
  const { project } = yield* findProject(actor, key);

  return yield* listIssues(
    actor,
    { projectId: project.id },
    listQueryOf(query)
  );
});

export const listWorkspaceIssues = Effect.fn("listWorkspaceIssues")(function* (
  actor: Actor,
  slug: string,
  query: IssueListQuery
) {
  const workspace = yield* requireWorkspace(actor, slug);

  return yield* listIssues(
    actor,
    { workspaceId: workspace.id },
    listQueryOf(query)
  );
});

export const countProjectIssues = Effect.fn("countProjectIssues")(function* (
  actor: Actor,
  key: string,
  query: IssueCountsQuery
) {
  const { project } = yield* findProject(actor, key);
  const db = yield* Db;

  return yield* db<StatusCount>`
    select i.status_id as "statusId", count(*)::int as count,
      count(*) filter (
        where s.category not in ('completed', 'canceled')
          or coalesce(i.completed_at, i.canceled_at)
            > now() - interval '14 days'
      )::int as recent
    from issues i
    join projects p on p.id = i.project_id
    join statuses s on s.id = i.status_id
    where i.project_id = ${project.id} and i.deleted_at is null
      ${issueFilters(actor, filtersOf(query))}
    group by i.status_id
  `;
});

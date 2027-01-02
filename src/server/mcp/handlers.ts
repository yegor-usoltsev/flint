import { Effect, flow } from "effect";
import type { Tool } from "effect/ai";
import type { HttpClient } from "effect/http";

import type { Actor } from "~/contract/auth";
import { invalid, notFound } from "~/contract/errors";
import type { Issue, IssueSummary } from "~/contract/issues";
import type { WikiPage } from "~/contract/wiki";
import { createComment, listComments } from "~/server/comments";
import { Config } from "~/server/config";
import { Db, sql } from "~/server/db/db";
import type { SqlError } from "~/server/db/db";
import { withActor } from "~/server/http/actor";
import type { Embeddings } from "~/server/integrations/openrouter";
import {
  getIssue,
  listProjectIssues,
  listWorkspaceIssues,
} from "~/server/issues/read";
import { createIssue, updateIssue } from "~/server/issues/write";
import { listLabels } from "~/server/labels";
import { ReadTools, WriteTools } from "~/server/mcp/tools";
import { listMembers } from "~/server/members";
import { getProject, listProjects } from "~/server/projects";
import type { Realtime } from "~/server/realtime/hub";
import { search } from "~/server/search";
import { getPage, listPages } from "~/server/wiki/read";
import { putPage } from "~/server/wiki/write";
import { listWorkspaces } from "~/server/workspaces";

type Tools = typeof ReadTools.tools & typeof WriteTools.tools;

type Parameters<Name extends keyof Tools> = Tool.Parameters<Tools[Name]>;

interface IssueNames {
  assignee: string | null;
  id: string;
  labels: string[];
  slug: string;
  status: string;
}

const issueLines = Effect.fnUntraced(function* (
  issues: readonly IssueSummary[]
) {
  const db = yield* Db;
  const { appUrl } = yield* Config;
  const ids = issues.map(({ id }) => id);

  const rows = yield* db<IssueNames>`
    select i.id, s.name as status, u.username as assignee, w.slug,
      array(
        select l.name from issue_labels il join labels l on l.id = il.label_id
        where il.issue_id = i.id order by l.position, l.created_at, l.id
      ) as labels
    from issues i
    join statuses s on s.id = i.status_id
    join projects p on p.id = i.project_id
    join workspaces w on w.id = p.workspace_id
    left join users u on u.id = i.assignee_id
    where i.id = any(${sql.array(ids, "uuid")})
  `;

  const names = new Map(rows.map((row) => [row.id, row]));

  return issues.flatMap(({ id, key, priority, title, updatedAt }) => {
    const row = names.get(id);

    return row === undefined
      ? []
      : [
          {
            key,
            priority,
            title,
            updatedAt,
            assignee: row.assignee,
            labels: [...row.labels],
            status: row.status,
            url: `${appUrl}/${row.slug}/issue/${key}`,
          },
        ];
  });
});

const issueView = Effect.fnUntraced(function* (issue: Issue) {
  const [line] = yield* issueLines([issue]);

  if (line === undefined) {
    return yield* notFound(`Issue ${issue.key}`);
  }

  return {
    ...line,
    createdAt: issue.createdAt,
    deleted: issue.deletedAt !== null,
    description: issue.description,
    development: issue.links,
    version: issue.version,
  };
});

const pageUrl = ({
  path,
  workspaceSlug,
}: Pick<WikiPage, "path" | "workspaceSlug">) =>
  Effect.map(Config, ({ appUrl }) => `${appUrl}/${workspaceSlug}/wiki/${path}`);

const readWorkspaces = Effect.fn("mcp.listWorkspaces")(function* (
  actor: Actor
) {
  const workspaces = yield* listWorkspaces(actor);

  return {
    workspaces: yield* Effect.forEach(workspaces, ({ name, slug }) =>
      Effect.map(listProjects(actor, slug, true), (projects) => ({
        name,
        projects,
        slug,
      }))
    ),
  };
});

const readProject = Effect.fn("mcp.getProject")(function* (
  actor: Actor,
  { project: key }: Parameters<"get_project">
) {
  const project = yield* getProject(actor, key);
  const workspace = project.workspaceSlug;
  const labels = yield* listLabels(actor, workspace, false);
  const members = yield* listMembers(actor, workspace);

  return {
    ...project,
    labels: labels.map(({ name }) => name),
    members: members.flatMap(({ pending, username }) =>
      pending ? [] : [username]
    ),
    workspace,
  };
});

const readIssues = Effect.fn("mcp.listIssues")(function* (
  actor: Actor,
  {
    limit = 50,
    project,
    text,
    workspace,
    ...filters
  }: Parameters<"list_issues">
) {
  const query = { ...filters, limit, q: text };

  if ((project === undefined) === (workspace === undefined)) {
    return yield* invalid("Pass either project or workspace");
  }

  const { issues, total } = yield* project === undefined
    ? listWorkspaceIssues(actor, workspace ?? "", query)
    : listProjectIssues(actor, project, query);

  return { issues: yield* issueLines(issues), total };
});

const readIssue = Effect.fn("mcp.getIssue")(function* (
  actor: Actor,
  { issue: key }: Parameters<"get_issue">
) {
  const issue = yield* issueView(yield* getIssue(actor, key));
  const comments = yield* listComments(actor, key);

  return {
    ...issue,
    comments: comments.map(({ author, body, createdAt }) => ({
      author: author.username,
      body,
      createdAt,
    })),
  };
});

const readSearch = Effect.fn("mcp.search")(function* (
  actor: Actor,
  { query, workspace }: Parameters<"search">
) {
  const { issues, pages } = yield* search(actor, workspace, { q: query });

  return { issues: yield* issueLines(issues), pages };
});

const readPages = Effect.fn("mcp.listWikiPages")(function* (
  actor: Actor,
  { prefix = "", workspace }: Parameters<"list_wiki_pages">
) {
  return { pages: yield* listPages(actor, workspace, prefix) };
});

const readPage = Effect.fn("mcp.getWikiPage")(function* (
  actor: Actor,
  { path, workspace }: Parameters<"get_wiki_page">
) {
  const page = yield* getPage(actor, workspace, path);

  return {
    ...page,
    updatedBy: page.updatedBy.username,
    url: yield* pageUrl(page),
  };
});

const named = <Item extends { readonly name: string }>(
  items: readonly Item[],
  what: string,
  name: string
) => {
  const wanted = name.trim().toLowerCase();
  const item = items.find((other) => other.name.toLowerCase() === wanted);
  const known = items.map((other) => other.name).join(", ");

  return item === undefined
    ? Effect.fail(
        invalid(`Unknown ${what} “${name}”; known: ${known || "none"}`)
      )
    : Effect.succeed(item);
};

const userIdOf = Effect.fnUntraced(function* (
  actor: Actor,
  slug: string,
  assignee: string
) {
  const name = assignee.trim().replace(/^@/u, "");
  const keyword = name.toLowerCase();

  if (keyword === "none") {
    return null;
  }

  if (keyword === "me") {
    return actor.userId;
  }

  const members = yield* listMembers(actor, slug);

  const users = members.flatMap(({ userId, username }) =>
    userId === null ? [] : [{ name: username, userId }]
  );

  return (yield* named(users, "member", name)).userId;
});

const idsOf = Effect.fnUntraced(function* (
  actor: Actor,
  key: string,
  { assignee, status }: Pick<Parameters<"create_issue">, "assignee" | "status">
) {
  const { statuses, workspaceSlug } = yield* getProject(actor, key);
  const labels = yield* listLabels(actor, workspaceSlug, false);

  return {
    labelIds: (names: readonly string[] = []) =>
      Effect.forEach(names, (name) =>
        Effect.map(named(labels, "label", name), ({ id }) => id)
      ),
    properties: {
      assigneeId:
        assignee === undefined
          ? undefined
          : yield* userIdOf(actor, workspaceSlug, assignee),
      statusId:
        status === undefined
          ? undefined
          : (yield* named(statuses, "status", status)).id,
    },
  };
});

const addIssue = Effect.fn("mcp.createIssue")(function* (
  actor: Actor,
  {
    description,
    labels,
    priority,
    project,
    title,
    ...names
  }: Parameters<"create_issue">
) {
  const { labelIds, properties } = yield* idsOf(actor, project, names);

  const issue = yield* createIssue(actor, project, {
    ...properties,
    description,
    labelIds: yield* labelIds(labels),
    priority,
    title,
  });

  return yield* issueView(issue);
});

const changeIssue = Effect.fn("mcp.updateIssue")(function* (
  actor: Actor,
  {
    addLabels,
    description,
    issue: key,
    priority,
    removeLabels,
    title,
    version,
    ...names
  }: Parameters<"update_issue">
) {
  if (description !== undefined && version === undefined) {
    return yield* invalid(
      "A new description needs the version that get_issue returned"
    );
  }

  const [project = ""] = key.split("-");
  const { labelIds, properties } = yield* idsOf(actor, project, names);

  const issue = yield* updateIssue(actor, key, {
    ...properties,
    addLabelIds: yield* labelIds(addLabels),
    description,
    priority,
    removeLabelIds: yield* labelIds(removeLabels),
    title,
    version,
  });

  return yield* issueView(issue);
});

const addComment = (actor: Actor, { body, issue }: Parameters<"add_comment">) =>
  createComment(actor, issue, { body });

const writePage = Effect.fn("mcp.putWikiPage")(function* (
  actor: Actor,
  { path, workspace, ...page }: Parameters<"put_wiki_page">
) {
  const saved = yield* putPage(actor, { path, slug: workspace }, page);

  return { revision: saved.revision, url: yield* pageUrl(saved) };
});

type Services = Config | Db | Embeddings | HttpClient.HttpClient | Realtime;

const withServices = Effect.map(
  Effect.context<Services>(),
  (services) =>
    <Input, A, E>(
      run: (
        actor: Actor,
        input: Input
      ) => Effect.Effect<A, E | SqlError, Services>
    ) =>
    (input: Input) =>
      withActor((actor) => run(actor, input)).pipe(
        Effect.provideContext(services)
      )
);

export const ReadHandlers = ReadTools.toLayer(
  Effect.map(withServices, (tool) => ({
    get_issue: tool(readIssue),
    get_project: tool(readProject),
    get_wiki_page: tool(readPage),
    list_issues: tool(readIssues),
    list_wiki_pages: tool(readPages),
    list_workspaces: tool(readWorkspaces),
    search: tool(readSearch),
  }))
);

export const WriteHandlers = WriteTools.toLayer(
  Effect.map(withServices, (tool) => ({
    add_comment: flow(tool(addComment), Effect.uninterruptible),
    create_issue: flow(tool(addIssue), Effect.uninterruptible),
    put_wiki_page: flow(tool(writePage), Effect.uninterruptible),
    update_issue: flow(tool(changeIssue), Effect.uninterruptible),
  }))
);

import {
  infiniteQueryOptions,
  queryOptions,
  useQuery,
} from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

import type { IssueListQuery } from "~/contract/issues";
import { maxIssueLimit } from "~/contract/issues";
import { flint } from "~/lib/api";
import type {
  ApiToken,
  Issue,
  IssueEvent,
  IssueSummary,
  LabelSummary,
  Member,
  Project,
  ProjectDetail,
  ProjectSummary,
  StatusCount,
  Webhook,
  WebhookDelivery,
} from "~/lib/api-types";
import { filterKeys, isFiltered } from "~/lib/issue-view";
import type { IssueSearch } from "~/lib/issue-view";

export const projectsQuery = (slug: string) =>
  queryOptions({
    queryFn: async (): Promise<ProjectSummary[]> =>
      await flint((client) =>
        client.projects.list({ params: { slug }, query: { counts: false } })
      ),
    queryKey: ["workspaces", slug, "projects"],
  });

export const projectCountsQuery = (slug: string) =>
  queryOptions({
    queryFn: async (): Promise<ProjectSummary[]> =>
      await flint((client) =>
        client.projects.list({ params: { slug }, query: {} })
      ),
    queryKey: ["workspaces", slug, "projects", "counts"],
    select: (projects) =>
      new Map(projects.map(({ id, openIssues }) => [id, openIssues ?? 0])),
  });

export const projectQuery = (key: string) =>
  queryOptions({
    queryFn: async (): Promise<ProjectDetail> =>
      await flint((client) => client.projects.get({ params: { key } })),
    queryKey: ["projects", key],
  });

export const webhooksQuery = (key: string) =>
  queryOptions({
    queryFn: async (): Promise<Webhook[]> =>
      await flint((client) => client.webhooks.list({ params: { key } })),
    queryKey: ["projects", key, "webhooks"],
  });

export const webhookDeliveriesQuery = (webhookId: string) =>
  queryOptions({
    queryFn: async (): Promise<WebhookDelivery[]> =>
      await flint((client) =>
        client.webhooks.deliveries({ params: { webhookId } })
      ),
    queryKey: ["webhooks", webhookId, "deliveries"],
    refetchInterval: 5000,
  });

export const membersQuery = (slug: string) =>
  queryOptions({
    queryFn: async (): Promise<Member[]> =>
      await flint((client) => client.members.list({ params: { slug } })),
    queryKey: ["workspaces", slug, "members"],
  });

export const tokensQuery = queryOptions({
  queryFn: async (): Promise<ApiToken[]> =>
    await flint((client) => client.tokens.list()),
  queryKey: ["tokens"],
});

export const labelsQuery = (slug: string) =>
  queryOptions({
    queryFn: async (): Promise<LabelSummary[]> =>
      await flint((client) =>
        client.labels.list({ params: { slug }, query: { counts: false } })
      ),
    queryKey: ["workspaces", slug, "labels"],
  });

export const labelCountsQuery = (slug: string) =>
  queryOptions({
    queryFn: async (): Promise<LabelSummary[]> =>
      await flint((client) =>
        client.labels.list({ params: { slug }, query: {} })
      ),
    queryKey: ["workspaces", slug, "labels", "counts"],
    select: (labels) =>
      new Map(labels.map(({ id, issueCount }) => [id, issueCount ?? 0])),
  });

export const trashQuery = (slug: string) =>
  queryOptions({
    queryFn: async () =>
      await flint((client) => client.trash.list({ params: { slug } })),
    queryKey: ["workspaces", slug, "trash"],
  });

export const listProjectIssues = async (
  key: string,
  query: IssueListQuery = {}
): Promise<IssueSummary[]> => {
  const { body } = await flint((client) =>
    client.issues.listProject({ params: { key }, query })
  );

  return body;
};

export const listWorkspaceIssues = async (
  slug: string,
  query: IssueListQuery = {}
): Promise<IssueSummary[]> => {
  const { body } = await flint((client) =>
    client.issues.listWorkspace({ params: { slug }, query })
  );

  return body;
};

export const issuesQuery = (project: Project) =>
  queryOptions({
    queryFn: async () => await listProjectIssues(project.key),
    queryKey: ["issues", project.id],
  });

const assignedPages = async (
  slug: string,
  offset = 0
): Promise<IssueSummary[]> => {
  const page = await listWorkspaceIssues(slug, { assignee: ["me"], offset });

  return page.length < maxIssueLimit
    ? page
    : [...page, ...(await assignedPages(slug, offset + page.length))];
};

export const assignedIssuesQuery = (slug: string, userId: string) =>
  queryOptions({
    queryFn: async () => await assignedPages(slug),
    queryKey: ["issues", "workspace", slug, "mine", userId],
  });

const filterParams = (search: IssueSearch) =>
  filterKeys.flatMap((key) =>
    (search[key] ?? []).map((value) => [key, String(value)])
  );

export const filteredIssuesKey = (project: Project) => [
  "issues",
  project.id,
  "filtered",
];

const filterQuery = (search: IssueSearch) => ({
  assignee: search.assignee,
  label: search.label,
  priority: search.priority,
  status: search.status,
});

export const filteredIssuesQuery = (project: Project, search: IssueSearch) => {
  const filters = filterParams(search);

  return queryOptions({
    queryFn: async () =>
      await listProjectIssues(project.key, filterQuery(search)),
    queryKey: [...filteredIssuesKey(project), filters],
  });
};

export const useWorkingSet = (
  project: Project,
  search: IssueSearch,
  enabled = true
) => {
  const issues = useQuery({ ...issuesQuery(project), enabled });

  const narrow =
    isFiltered(search) && (issues.data?.length ?? 0) >= maxIssueLimit;

  const filtered = useQuery({
    ...filteredIssuesQuery(project, search),
    enabled: enabled && narrow,
  });

  const query = narrow ? filtered : issues;

  return {
    query,
    truncated: (query.data?.length ?? 0) >= maxIssueLimit,
  };
};

const closedPage = 50;

export const closedIssuesQuery = (project: Project, search: IssueSearch) => {
  const filters = filterParams(search);

  return infiniteQueryOptions({
    getNextPageParam: (last: IssueSummary[], pages) =>
      last.length < closedPage ? undefined : pages.length * closedPage,
    initialPageParam: 0,
    queryFn: async ({ pageParam }) =>
      await listProjectIssues(project.key, {
        ...filterQuery(search),
        closed: true,
        limit: closedPage,
        offset: pageParam,
      }),
    queryKey: ["issues", project.id, "closed", filters],
  });
};

export const issueCountsQuery = (project: Project, search: IssueSearch) => {
  const query = filterQuery(search);

  return queryOptions({
    queryFn: async (): Promise<StatusCount[]> =>
      await flint((client) =>
        client.issues.counts({ params: { key: project.key }, query })
      ),
    queryKey: ["issues", project.id, "counts", query],
  });
};

export const issueQuery = (projectId: string, key: string) =>
  queryOptions({
    queryFn: async (): Promise<Issue> =>
      await flint((client) => client.issues.get({ params: { issueKey: key } })),
    queryKey: ["issues", projectId, "detail", key.toUpperCase()],
  });

export const listActivity = async (issueKey: string): Promise<IssueEvent[]> =>
  await flint((client) => client.issues.activity({ params: { issueKey } }));

export const timelineQuery = (issue: Pick<IssueSummary, "id" | "key">) =>
  queryOptions({
    queryFn: async () => {
      const [comments, events] = await Promise.all([
        flint((client) =>
          client.comments.list({ params: { issueKey: issue.key } })
        ),
        listActivity(issue.key),
      ]);

      return { comments, events };
    },
    queryKey: ["timeline", issue.id],
  });

export const prefetchIssue = async (
  queryClient: QueryClient,
  issue: Pick<IssueSummary, "id" | "key" | "projectId">
) => {
  await Promise.all([
    queryClient.query(issueQuery(issue.projectId, issue.key)),
    queryClient.query(timelineQuery(issue)),
  ]).catch(() => null);
};

import { Context, Schema, SchemaTransformation } from "effect";
import { Tool, Toolkit } from "effect/ai";

import { CurrentActor } from "~/contract/auth";
import { CreateCommentSchema } from "~/contract/comments";
import {
  Conflict,
  Forbidden,
  InvalidRequest,
  NotFound,
} from "~/contract/errors";
import {
  DescriptionSchema,
  GitLinkSchema,
  PrioritySchema,
  TitleSchema,
  UpdateIssueSchema,
} from "~/contract/issues";
import {
  StatusCategorySchema,
  TimestampSchema,
  UserRefSchema,
} from "~/contract/schemas";
import { SearchQuerySchema } from "~/contract/search";
import { PutPageSchema, WikiNodeKindSchema } from "~/contract/wiki";

const describe = <S extends Schema.Top>(schema: S, description: string) =>
  schema.annotate({ description });

const Text = Schema.String;
const Names = Schema.Array(Text);
const ShortText = Text.pipe(Schema.check(Schema.isMaxLength(200)));

const upTo100 = <S extends Schema.Top>(item: S) =>
  Schema.Array(item).pipe(Schema.check(Schema.isMaxLength(100)));

const NamesInput = upTo100(ShortText);

const ProjectKey = describe(Text, "Project key, such as ENG");
const WorkspaceSlug = describe(Text, "Workspace slug from list_workspaces");
const IssueKey = describe(Text, "Issue key, such as ENG-12");
const PagePath = describe(Text, "Page path, such as guides/deploy");
const Markdown = "Markdown; an issue key such as ENG-12 becomes a link";

const priorityNames = ["none", "urgent", "high", "medium", "low"] as const;
const priorities = { high: 2, low: 4, medium: 3, none: 0, urgent: 1 } as const;

const PriorityName = Schema.Literals(priorityNames).pipe(
  Schema.decodeTo(
    PrioritySchema,
    SchemaTransformation.transform({
      decode: (name) => priorities[name],
      encode: (priority) => priorityNames[priority],
    })
  )
);

const issueFields = {
  assignee: Schema.NullOr(Text),
  key: Text,
  labels: Names,
  priority: PriorityName,
  status: Text,
  title: Text,
  updatedAt: TimestampSchema,
  url: Text,
};

const IssueLine = Schema.Struct(issueFields);

const IssueView = Schema.Struct({
  ...issueFields,
  createdAt: TimestampSchema,
  deleted: Schema.Boolean,
  description: Text,
  development: Schema.Array(
    Schema.Struct({
      ciState: GitLinkSchema.fields.ciState,
      kind: GitLinkSchema.fields.kind,
      state: GitLinkSchema.fields.state,
      title: Text,
      url: Text,
    })
  ),
  version: Schema.Int,
});

const PageLine = Schema.Struct({
  path: Text,
  title: Text,
  updatedAt: TimestampSchema,
});

const PageView = Schema.Struct({
  ...PageLine.fields,
  body: Text,
  revision: Schema.Int,
  updatedBy: UserRefSchema.fields.username,
  url: Text,
});

const common = {
  dependencies: [CurrentActor],
  failure: Schema.Union([InvalidRequest, Forbidden, NotFound, Conflict]),
};

const reads = Context.make(Tool.Readonly, true).pipe(
  Context.add(Tool.OpenWorld, false)
);

const adds = Context.make(Tool.Destructive, false).pipe(
  Context.add(Tool.OpenWorld, false)
);

export const ReadTools = Toolkit.make(
  Tool.make("list_workspaces", {
    ...common,
    description: "List the workspaces you can reach, with their projects.",
    success: Schema.Struct({
      workspaces: Schema.Array(
        Schema.Struct({
          name: Text,
          projects: Schema.Array(
            Schema.Struct({
              key: Text,
              name: Text,
              openIssues: Schema.optionalKey(Schema.Int),
            })
          ),
          slug: Text,
        })
      ),
    }),
  }).annotateMerge(reads),
  Tool.make("get_project", {
    ...common,
    description:
      "Get the statuses, labels and members of a project; issues take their names.",
    parameters: Schema.Struct({ project: ProjectKey }),
    success: Schema.Struct({
      key: Text,
      labels: Names,
      members: Names,
      name: Text,
      statuses: Schema.Array(
        Schema.Struct({ category: StatusCategorySchema, name: Text })
      ),
      workspace: Text,
    }),
  }).annotateMerge(reads),
  Tool.make("list_issues", {
    ...common,
    description:
      "List the open issues of a project or a whole workspace and those closed in the last 14 days, work in progress first. Values of one filter are alternatives, and an issue has to pass every filter.",
    parameters: Schema.Struct({
      assignee: Schema.optionalKey(
        describe(NamesInput, "Usernames, me or none")
      ),
      closed: Schema.optionalKey(
        describe(Schema.Boolean, "Only closed issues, newest first")
      ),
      label: Schema.optionalKey(NamesInput),
      limit: Schema.optionalKey(
        describe(
          Schema.Number.pipe(
            Schema.check(
              Schema.isInt(),
              Schema.isBetween({ maximum: 200, minimum: 1 })
            )
          ),
          "50 by default"
        )
      ),
      offset: Schema.optionalKey(
        Schema.Number.pipe(
          Schema.check(
            Schema.isInt(),
            Schema.isBetween({ maximum: 1_000_000, minimum: 0 })
          )
        )
      ),
      priority: Schema.optionalKey(upTo100(PriorityName)),
      project: Schema.optionalKey(ProjectKey),
      status: Schema.optionalKey(NamesInput),
      text: Schema.optionalKey(
        describe(ShortText, "Words in the title or description")
      ),
      workspace: Schema.optionalKey(WorkspaceSlug),
    }),
    success: Schema.Struct({
      issues: Schema.Array(IssueLine),
      total: Schema.Int,
    }),
  }).annotateMerge(reads),
  Tool.make("get_issue", {
    ...common,
    description:
      "Get an issue with its description, comments, branches, commits and pull requests.",
    parameters: Schema.Struct({ issue: IssueKey }),
    success: Schema.Struct({
      ...IssueView.fields,
      comments: Schema.Array(
        Schema.Struct({ author: Text, body: Text, createdAt: TimestampSchema })
      ),
    }),
  }).annotateMerge(reads),
  Tool.make("search", {
    ...common,
    description:
      "Search the issues, closed ones included, and wiki pages of a workspace by words and by meaning.",
    parameters: Schema.Struct({
      query: SearchQuerySchema.fields.q,
      workspace: WorkspaceSlug,
    }),
    success: Schema.Struct({
      issues: Schema.Array(IssueLine),
      pages: Schema.Array(PageLine),
    }),
  }).annotateMerge(reads),
  Tool.make("list_wiki_pages", {
    ...common,
    description: "List the pages and folders of a workspace's wiki.",
    parameters: Schema.Struct({
      prefix: Schema.optionalKey(
        describe(Text, "Only paths that start with this, such as guides/")
      ),
      workspace: WorkspaceSlug,
    }),
    success: Schema.Struct({
      pages: Schema.Array(
        Schema.Struct({ ...PageLine.fields, kind: WikiNodeKindSchema })
      ),
    }),
  }).annotateMerge(reads),
  Tool.make("get_wiki_page", {
    ...common,
    description: "Get a wiki page with its Markdown body and revision.",
    parameters: Schema.Struct({ path: PagePath, workspace: WorkspaceSlug }),
    success: PageView,
  }).annotateMerge(reads)
);

const properties = {
  assignee: Schema.optionalKey(describe(Text, "A username, me or none")),
  priority: Schema.optionalKey(PriorityName),
  status: Schema.optionalKey(describe(Text, "Status name from get_project")),
};

export const WriteTools = Toolkit.make(
  Tool.make("create_issue", {
    ...common,
    description:
      "Create an issue. Look for an existing one with search first. Without a status it starts in the project's backlog.",
    parameters: Schema.Struct({
      ...properties,
      description: Schema.optionalKey(describe(DescriptionSchema, Markdown)),
      labels: Schema.optionalKey(
        describe(NamesInput, "Label names from get_project")
      ),
      project: ProjectKey,
      title: TitleSchema,
    }),
    success: IssueView,
  }).annotateMerge(adds),
  Tool.make("update_issue", {
    ...common,
    description:
      "Change the given properties of an issue. A new description replaces the whole old one and needs the version that get_issue returned.",
    parameters: Schema.Struct({
      ...properties,
      addLabels: Schema.optionalKey(NamesInput),
      description: Schema.optionalKey(describe(DescriptionSchema, Markdown)),
      issue: IssueKey,
      removeLabels: Schema.optionalKey(NamesInput),
      title: Schema.optionalKey(TitleSchema),
      version: UpdateIssueSchema.fields.version,
    }),
    success: IssueView,
  }).annotate(Tool.OpenWorld, false),
  Tool.make("add_comment", {
    ...common,
    description: "Comment on an issue.",
    parameters: Schema.Struct({
      body: describe(CreateCommentSchema.fields.body, Markdown),
      issue: IssueKey,
    }),
    success: Schema.Struct({ createdAt: TimestampSchema }),
  }).annotateMerge(adds),
  Tool.make("put_wiki_page", {
    ...common,
    description:
      "Create a wiki page or replace its whole body; older revisions stay in the history.",
    parameters: Schema.Struct({
      baseRevision: describe(
        PutPageSchema.fields.baseRevision.schema,
        "The revision get_wiki_page returned, or 0 for a new page"
      ),
      body: describe(PutPageSchema.fields.body.schema, Markdown),
      path: PagePath,
      title: Schema.optionalKey(PutPageSchema.fields.title.schema),
      workspace: WorkspaceSlug,
    }),
    success: Schema.Struct({ revision: Schema.Int, url: Text }),
  }).annotateMerge(adds)
);

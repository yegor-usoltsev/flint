import { Schema, SchemaTransformation } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { generateKeyBetween } from "fractional-indexing";

import { errors } from "~/contract/errors";
import {
  booleanParam,
  ColorSchema,
  list,
  normalizedText,
  requiredText,
  StatusCategorySchema,
  TimestampSchema,
  trimmed,
  UserRefSchema,
  uuid,
  wholeNumberParam,
} from "~/contract/schemas";

export const maxIssueLimit = 1000;

export const totalCountHeader = "X-Total-Count";

export const PrioritySchema = Schema.Literals([0, 1, 2, 3, 4]).annotate({
  message: "Priority must be 0 (none) to 4 (low)",
});

export type Priority = typeof PrioritySchema.Type;

export const priorityNames = ["none", "urgent", "high", "medium", "low"];

const PriorityParam = Schema.String.pipe(
  Schema.decodeTo(
    PrioritySchema,
    SchemaTransformation.transform({
      decode: (value) => {
        const name = value.trim().toLowerCase();

        // SAFETY: PrioritySchema checks the number right after this step.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- See the SAFETY note.
        return (
          priorityNames.includes(name)
            ? priorityNames.indexOf(name)
            : Number(name)
        ) as Priority;
      },
      encode: String,
    })
  )
);

export const PullRequestStateSchema = Schema.Literals([
  "closed",
  "draft",
  "merged",
  "open",
]);

export const CommitStatusStateSchema = Schema.Literals([
  "error",
  "failure",
  "pending",
  "skipped",
  "success",
  "warning",
]);

export const CommitCheckSchema = Schema.Struct({
  context: Schema.String,
  description: Schema.String,
  state: CommitStatusStateSchema,
  targetUrl: Schema.String,
  updatedAt: TimestampSchema,
});

export const GitLinkSchema = Schema.Struct({
  authorLogin: Schema.NullOr(Schema.String),
  checks: list(CommitCheckSchema),
  ciState: Schema.NullOr(CommitStatusStateSchema),
  externalId: Schema.String,
  headSha: Schema.NullOr(Schema.String),
  id: Schema.String,
  kind: Schema.Literals(["branch", "commit", "pull_request"]),
  occurredAt: TimestampSchema,
  repo: Schema.String,
  repoUrl: Schema.String,
  state: Schema.NullOr(
    Schema.Union([PullRequestStateSchema, Schema.Literal("deleted")])
  ),
  title: Schema.String,
  url: Schema.String,
});

export const RelatedIssueSchema = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  projectId: Schema.String,
  status: Schema.Struct({
    category: StatusCategorySchema,
    color: ColorSchema,
    name: Schema.String,
  }),
  title: Schema.String,
});

export const IssueRelationsSchema = Schema.Struct({
  blockedBy: list(RelatedIssueSchema),
  blocks: list(RelatedIssueSchema),
  children: list(RelatedIssueSchema),
  parent: Schema.NullOr(RelatedIssueSchema),
});

const summaryFields = {
  assigneeId: Schema.NullOr(Schema.String),
  blocked: Schema.Boolean,
  canceledAt: Schema.NullOr(TimestampSchema),
  checklistDone: Schema.Number,
  checklistTotal: Schema.Number,
  ciState: Schema.NullOr(CommitStatusStateSchema),
  completedAt: Schema.NullOr(TimestampSchema),
  createdAt: TimestampSchema,
  creatorId: Schema.String,
  id: Schema.String,
  key: Schema.String,
  labelIds: list(Schema.String),
  number: Schema.Number,
  priority: PrioritySchema,
  projectId: Schema.String,
  pullRequestState: Schema.NullOr(PullRequestStateSchema),
  sortKey: Schema.String,
  statusId: Schema.String,
  title: Schema.String,
  updatedAt: TimestampSchema,
  version: Schema.Number,
};

export const IssueSummarySchema = Schema.Struct(summaryFields);

export const IssueSchema = Schema.Struct({
  ...summaryFields,
  deletedAt: Schema.NullOr(TimestampSchema),
  description: Schema.String,
  links: list(GitLinkSchema),
  relations: IssueRelationsSchema,
});

export const StatusCountSchema = Schema.Struct({
  count: Schema.Number,
  recent: Schema.Number,
  statusId: Schema.String,
});

export const IssueEventKindSchema = Schema.Literals([
  "assignee",
  "blocker_added",
  "blocker_removed",
  "comment_created",
  "comment_deleted",
  "comment_edited",
  "created",
  "deleted",
  "description",
  "label_added",
  "label_removed",
  "parent",
  "priority",
  "restored",
  "status",
  "title",
]);

const IssueEventValue = Schema.NullOr(
  Schema.Union([Schema.Number, Schema.String])
);

export const IssueEventSchema = Schema.Struct({
  actor: Schema.NullOr(UserRefSchema),
  createdAt: TimestampSchema,
  fromValue: IssueEventValue,
  id: Schema.String,
  kind: IssueEventKindSchema,
  toValue: IssueEventValue,
  viaApi: Schema.Boolean,
  viaJev: Schema.Boolean,
});

export const IssueFieldSchema = Schema.Literals([
  "assignee",
  "description",
  "labels",
  "priority",
  "relations",
  "status",
  "title",
]);

export const TitleSchema = requiredText("Title", 500);

export const DescriptionSchema = Schema.String.annotate({
  message: "Description must be text",
}).pipe(
  Schema.check(
    Schema.isMaxLength(200_000, {
      message: "Description must be at most 200,000 characters",
    })
  )
);

const isSortKey = (key: string) => {
  try {
    generateKeyBetween(key, null);

    return true;
  } catch {
    return false;
  }
};

const invalidSortKey = { message: "Invalid sort key" };

export const SortKeySchema = Schema.String.annotate(invalidSortKey).pipe(
  Schema.check(
    Schema.isMaxLength(100, invalidSortKey),
    Schema.isPattern(/^[0-9A-Za-z]+$/u, invalidSortKey),
    Schema.makeFilter(isSortKey, invalidSortKey)
  )
);

const AssigneeIdSchema = Schema.NullOr(uuid("The assignee id"));

const StatusIdSchema = uuid("The status id");

const LabelIds = Schema.Array(uuid("A label id")).pipe(
  Schema.check(
    Schema.isMaxLength(100, { message: "An issue can have at most 100 labels" })
  )
);

const BlockerIds = Schema.Array(uuid("A blocker id")).pipe(
  Schema.check(
    Schema.isMaxLength(100, { message: "Pass at most 100 blockers at once" })
  )
);

const ParentIdSchema = Schema.NullOr(uuid("The parent id"));

export const CreateIssueSchema = Schema.Struct({
  assigneeId: Schema.optionalKey(AssigneeIdSchema),
  blockedByIds: Schema.optionalKey(BlockerIds),
  description: Schema.optionalKey(DescriptionSchema),
  id: Schema.optionalKey(uuid("The issue id")),
  labelIds: Schema.optionalKey(LabelIds),
  parentId: Schema.optionalKey(ParentIdSchema),
  priority: Schema.optionalKey(PrioritySchema),
  sortKey: Schema.optionalKey(SortKeySchema),
  statusId: Schema.optionalKey(StatusIdSchema),
  title: TitleSchema.annotateKey({ messageMissingKey: "Title is required" }),
});

export type CreateIssue = typeof CreateIssueSchema.Type;

export const UpdateIssueSchema = Schema.Struct({
  addBlockedByIds: Schema.optionalKey(BlockerIds),
  addLabelIds: Schema.optionalKey(LabelIds),
  assigneeId: Schema.optionalKey(AssigneeIdSchema),
  description: Schema.optionalKey(DescriptionSchema),
  labelIds: Schema.optionalKey(LabelIds),
  parentId: Schema.optionalKey(ParentIdSchema),
  priority: Schema.optionalKey(PrioritySchema),
  removeBlockedByIds: Schema.optionalKey(BlockerIds),
  removeLabelIds: Schema.optionalKey(LabelIds),
  sortKey: Schema.optionalKey(SortKeySchema),
  statusId: Schema.optionalKey(StatusIdSchema),
  title: Schema.optionalKey(TitleSchema),
  version: Schema.optionalKey(
    Schema.Number.pipe(
      Schema.check(
        Schema.isInt({ message: "version must be a whole number" }),
        Schema.isGreaterThanOrEqualTo(1, {
          message: "version must be at least 1",
        })
      )
    )
  ),
});

export type UpdateIssue = typeof UpdateIssueSchema.Type;

const filter = (name: string) =>
  Schema.optional(
    Schema.Array(
      Schema.String.pipe(
        Schema.check(
          Schema.isMaxLength(200, {
            message: `A ${name} filter must be at most 200 characters`,
          })
        )
      )
    ).pipe(
      Schema.check(
        Schema.isMaxLength(100, {
          message: `Pass at most 100 ${name} filters`,
        })
      )
    )
  );

const filterFields = {
  assignee: filter("assignee"),
  blocked: Schema.optional(booleanParam("blocked")),
  label: filter("label"),
  priority: Schema.optional(
    Schema.Array(PriorityParam).pipe(
      Schema.check(
        Schema.isMaxLength(100, { message: "Pass at most 100 priorities" })
      )
    )
  ),
  q: Schema.optional(
    normalizedText(
      "The search text must be text",
      trimmed,
      Schema.isMaxLength(200, {
        message: "The search text must be at most 200 characters",
      })
    )
  ),
  status: filter("status"),
};

export const IssueCountsQuerySchema = Schema.Struct(filterFields);

export type IssueCountsQuery = typeof IssueCountsQuerySchema.Type;

export const IssueListQuerySchema = Schema.Struct({
  ...filterFields,
  closed: Schema.optional(booleanParam("closed")),
  limit: Schema.optional(wholeNumberParam("limit", maxIssueLimit, 1)),
  offset: Schema.optional(wholeNumberParam("offset", 1_000_000)),
});

export type IssueListQuery = typeof IssueListQuerySchema.Type;

const IssuePage = HttpApiSchema.WithHeaders(list(IssueSummarySchema), {
  "x-total-count": Schema.optionalKey(Schema.NumberFromString),
});

const issueKey = { issueKey: Schema.String };

const issuePath = "/issues/:issueKey";

export const IssuesApi = HttpApiGroup.make("issues").add(
  HttpApiEndpoint.get("listProject", "/projects/:key/issues", {
    error: errors.NotFound,
    params: { key: Schema.String },
    query: IssueListQuerySchema,
    success: IssuePage,
  }),
  HttpApiEndpoint.post("create", "/projects/:key/issues", {
    error: [errors.NotFound, errors.Conflict],
    params: { key: Schema.String },
    payload: CreateIssueSchema,
    success: IssueSchema.pipe(HttpApiSchema.status(201)),
  }),
  HttpApiEndpoint.get("counts", "/projects/:key/issue-counts", {
    error: errors.NotFound,
    params: { key: Schema.String },
    query: IssueCountsQuerySchema,
    success: list(StatusCountSchema),
  }),
  HttpApiEndpoint.get("listWorkspace", "/workspaces/:slug/issues", {
    error: errors.NotFound,
    params: { slug: Schema.String },
    query: IssueListQuerySchema,
    success: IssuePage,
  }),
  HttpApiEndpoint.get("get", issuePath, {
    error: errors.NotFound,
    params: issueKey,
    success: IssueSchema,
  }),
  HttpApiEndpoint.patch("update", issuePath, {
    error: [errors.NotFound, errors.Conflict],
    params: issueKey,
    payload: UpdateIssueSchema,
    success: IssueSchema,
  }),
  HttpApiEndpoint.delete("delete", issuePath, {
    error: [errors.NotFound, errors.Conflict],
    params: issueKey,
    success: IssueSchema,
  }),
  HttpApiEndpoint.post("restore", `${issuePath}/restore`, {
    error: errors.NotFound,
    params: issueKey,
    success: IssueSchema,
  }),
  HttpApiEndpoint.get("activity", `${issuePath}/activity`, {
    error: errors.NotFound,
    params: issueKey,
    success: list(IssueEventSchema),
  })
);

export type IssueSummary = typeof IssueSummarySchema.Type;

export type Issue = typeof IssueSchema.Type;

export type RelatedIssue = typeof RelatedIssueSchema.Type;

export type IssueRelations = typeof IssueRelationsSchema.Type;

export type GitLink = typeof GitLinkSchema.Type;

export type CommitCheck = typeof CommitCheckSchema.Type;

export type StatusCount = typeof StatusCountSchema.Type;

export type IssueEvent = typeof IssueEventSchema.Type;

export type IssueEventKind = typeof IssueEventKindSchema.Type;

export type IssueField = typeof IssueFieldSchema.Type;

export type PullRequestState = typeof PullRequestStateSchema.Type;

export type CommitStatusState = typeof CommitStatusStateSchema.Type;

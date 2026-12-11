import type { Types } from "effect";

import type {
  Issue as ContractIssue,
  IssueEvent as ContractIssueEvent,
  IssueField,
  IssueSummary as ContractIssueSummary,
  StatusCount as ContractStatusCount,
} from "~/contract/issues";
import type {
  Label as ContractLabel,
  LabelSummary as ContractLabelSummary,
} from "~/contract/labels";
import type { Me as ContractMe } from "~/contract/me";
import type { Member as ContractMember } from "~/contract/members";
import type { Presence as ContractPresence } from "~/contract/presence";
import type {
  Project as ContractProject,
  ProjectDetail as ContractProjectDetail,
  ProjectSummary as ContractProjectSummary,
  Status as ContractStatus,
} from "~/contract/projects";
import type { UserRef } from "~/contract/schemas";
import type {
  ApiToken as ContractApiToken,
  CreatedApiToken as ContractCreatedApiToken,
} from "~/contract/tokens";
import type {
  Workspace as ContractWorkspace,
  WorkspaceRef as ContractWorkspaceRef,
} from "~/contract/workspaces";
import type { Priority } from "~/lib/priorities";

export interface ApiErrorBody {
  error: { code: string; current?: unknown; message: string };
}

export interface JevTriage {
  issue: Issue | null;
  labelIds: string[];
  priority: Priority | null;
}

export interface Comment {
  author: UserRef;
  body: string;
  createdAt: string;
  editedAt: string | null;
  id: string;
  issueId: string;
  version: number;
  viaApi: boolean;
}

export type WikiNodeKind = "folder" | "page";

export interface WikiPageSummary {
  id: string;
  kind: WikiNodeKind;
  path: string;
  revision: number;
  sortKey: string;
  title: string;
  updatedAt: string;
  updatedBy: UserRef;
}

export interface TrashedIssue {
  deletedAt: string;
  deletedBy: UserRef | null;
  id: string;
  key: string;
  projectId: string;
  purgeAt: string;
  title: string;
}

export interface TrashedPage {
  deletedAt: string;
  deletedBy: UserRef | null;
  descendants: number;
  id: string;
  kind: WikiNodeKind;
  path: string;
  purgeAt: string;
  title: string;
}

export interface Trash {
  issues: TrashedIssue[];
  pages: TrashedPage[];
}

export interface WikiPage extends WikiPageSummary {
  body: string;
  createdAt: string;
  workspaceSlug: string;
}

export interface WikiRevisionSummary {
  author: UserRef;
  createdAt: string;
  revision: number;
  title: string;
  updatedAt: string;
  viaApi: boolean;
}

export interface WikiRevision extends WikiRevisionSummary {
  body: string;
}

export interface WikiPageHit {
  id: string;
  path: string;
  score: number;
  title: string;
  updatedAt: string;
}

export type IssueHit = IssueSummary & { score: number };

export interface SearchResults {
  issues: IssueHit[];
  pages: WikiPageHit[];
  semantic: boolean;
}

export interface Attachment {
  contentType: string;
  createdAt: string;
  filename: string;
  id: string;
  issueId: string | null;
  pageId: string | null;
  size: number;
  uploader: UserRef;
  url: string;
}

export type RealtimeEntity =
  | "attachment"
  | "comment"
  | "issue"
  | "label"
  | "member"
  | "presence"
  | "project"
  | "wiki"
  | "workspace";

export interface RealtimeEvent {
  actorId?: string;
  entity: RealtimeEntity;
  fields?: IssueField[];
  id: string;
  issue?: IssueSummary;
  issueId?: string;
  page?: WikiPageSummary;
  pageId?: string;
  projectId: string | null;
  userIds?: string[];
}

export type {
  CommitCheck,
  CommitStatusState,
  GitLink,
  IssueEventKind,
  IssueField,
  PullRequestState,
} from "~/contract/issues";

export type IssueSummary = Types.Mutable<ContractIssueSummary>;

export type Issue = Types.Mutable<ContractIssue>;

export type IssueEvent = Types.Mutable<ContractIssueEvent>;

export type IssueEventValue = IssueEvent["fromValue"];

export type StatusCount = Types.Mutable<ContractStatusCount>;

export type { Role, StatusCategory, UserRef } from "~/contract/schemas";

export type Me = Types.Mutable<ContractMe>;

export type WorkspaceRef = Types.Mutable<ContractWorkspaceRef>;

export type Workspace = Types.Mutable<ContractWorkspace>;

export type Member = Types.Mutable<ContractMember>;

export type Project = Types.Mutable<ContractProject>;

export type Status = Types.Mutable<ContractStatus>;

export type ProjectSummary = Types.Mutable<ContractProjectSummary>;

export type ProjectDetail = Types.Mutable<ContractProjectDetail>;

export type Label = Types.Mutable<ContractLabel>;

export type LabelSummary = Types.Mutable<ContractLabelSummary>;

export type ApiToken = Types.Mutable<ContractApiToken>;

export type CreatedApiToken = Types.Mutable<ContractCreatedApiToken>;

export type Presence = Types.Mutable<ContractPresence>;

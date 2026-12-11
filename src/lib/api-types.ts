import type { Types } from "effect";

import type {
  Issue as ContractIssue,
  IssueEvent as ContractIssueEvent,
  IssueField,
  IssueSummary as ContractIssueSummary,
  StatusCount as ContractStatusCount,
} from "~/contract/issues";
import type { Role, StatusCategory, UserRef } from "~/contract/schemas";
import type { Color } from "~/lib/colors";
import type { Priority } from "~/lib/priorities";
import type { ProjectIcon } from "~/lib/project-icons";

export interface ApiErrorBody {
  error: { code: string; current?: unknown; message: string };
}

export interface Me {
  avatarUrl: string;
  displayName: string;
  email: string;
  giteaUrl: string;
  id: string;
  isInstanceAdmin: boolean;
  jev: boolean;
  semanticSearch: boolean;
  trashDays: number;
  username: string;
  workspaces: Workspace[];
}

export interface WorkspaceRef {
  id: string;
  name: string;
  slug: string;
}

export interface Workspace extends WorkspaceRef {
  color: Color;
  logoUrl: string | null;
  role: Role;
}

export interface Member {
  avatarUrl: string;
  displayName: string;
  joinedAt: string;
  pending: boolean;
  role: Role;
  userId: string | null;
  username: string;
}

export interface Project {
  color: Color;
  icon: ProjectIcon;
  id: string;
  key: string;
  name: string;
  workspaceSlug: string;
}

export interface Status {
  category: StatusCategory;
  color: Color;
  id: string;
  name: string;
  position: number;
}

export interface ProjectSummary extends Project {
  createdAt: string;
  openIssues?: number;
}

export interface ProjectDetail extends Project {
  statuses: Status[];
}

export interface Label {
  color: Color;
  id: string;
  name: string;
}

export interface LabelSummary extends Label {
  issueCount?: number;
}

export interface ApiToken {
  createdAt: string;
  id: string;
  lastUsedAt: string | null;
  name: string;
  prefix: string;
  workspaces: WorkspaceRef[] | null;
}

export interface CreatedApiToken extends ApiToken {
  token: string;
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

export interface Presence {
  targetId: string;
  userIds: string[];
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

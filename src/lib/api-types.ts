import type { Types } from "effect";

import type { Attachment as ContractAttachment } from "~/contract/attachments";
import type { Comment as ContractComment } from "~/contract/comments";
import type { Envelope } from "~/contract/errors";
import type {
  Issue as ContractIssue,
  IssueEvent as ContractIssueEvent,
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
import type { RealtimeEvent as ContractRealtimeEvent } from "~/contract/realtime";
import type {
  IssueHit as ContractIssueHit,
  SearchResults as ContractSearchResults,
  WikiPageHit as ContractWikiPageHit,
} from "~/contract/search";
import type {
  ApiToken as ContractApiToken,
  CreatedApiToken as ContractCreatedApiToken,
} from "~/contract/tokens";
import type {
  Trash as ContractTrash,
  TrashedIssue as ContractTrashedIssue,
  TrashedPage as ContractTrashedPage,
} from "~/contract/trash";
import type { JevTriage as ContractJevTriage } from "~/contract/triage";
import type {
  CreatedWebhook as ContractCreatedWebhook,
  Webhook as ContractWebhook,
  WebhookDelivery as ContractWebhookDelivery,
} from "~/contract/webhooks";
import type {
  WikiPage as ContractWikiPage,
  WikiPageSummary as ContractWikiPageSummary,
  WikiRevision as ContractWikiRevision,
  WikiRevisionSummary as ContractWikiRevisionSummary,
} from "~/contract/wiki";
import type {
  Workspace as ContractWorkspace,
  WorkspaceRef as ContractWorkspaceRef,
} from "~/contract/workspaces";

export type ApiErrorBody = Types.Mutable<Envelope>;

export type Attachment = Types.Mutable<ContractAttachment>;

export type RealtimeEvent = Types.Mutable<ContractRealtimeEvent>;

export type { RealtimeEntity } from "~/contract/realtime";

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

export type Webhook = Types.Mutable<ContractWebhook>;

export type CreatedWebhook = Types.Mutable<ContractCreatedWebhook>;

export type WebhookDelivery = Types.Mutable<ContractWebhookDelivery>;

export type Presence = Types.Mutable<ContractPresence>;

export type Comment = Types.Mutable<ContractComment>;

export type JevTriage = Types.Mutable<ContractJevTriage>;

export type { WikiNodeKind } from "~/contract/wiki";

export type WikiPageSummary = Types.Mutable<ContractWikiPageSummary>;

export type WikiPage = Types.Mutable<ContractWikiPage>;

export type WikiRevisionSummary = Types.Mutable<ContractWikiRevisionSummary>;

export type WikiRevision = Types.Mutable<ContractWikiRevision>;

export type TrashedIssue = Types.Mutable<ContractTrashedIssue>;

export type TrashedPage = Types.Mutable<ContractTrashedPage>;

export type Trash = Types.Mutable<ContractTrash>;

export type IssueHit = Types.Mutable<ContractIssueHit>;

export type WikiPageHit = Types.Mutable<ContractWikiPageHit>;

export type SearchResults = Types.Mutable<ContractSearchResults>;

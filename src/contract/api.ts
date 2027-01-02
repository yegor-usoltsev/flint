import { HttpApi } from "effect/http-api";

import { AttachmentsApi } from "~/contract/attachments";
import { Authentication } from "~/contract/auth";
import { CommentsApi } from "~/contract/comments";
import { IssuesApi } from "~/contract/issues";
import { LabelsApi } from "~/contract/labels";
import { MeApi } from "~/contract/me";
import { MembersApi } from "~/contract/members";
import { PresenceApi } from "~/contract/presence";
import { ProjectsApi } from "~/contract/projects";
import { RealtimeApi } from "~/contract/realtime";
import { SearchApi } from "~/contract/search";
import { TokensApi } from "~/contract/tokens";
import { TrashApi } from "~/contract/trash";
import { TriageApi } from "~/contract/triage";
import { WebhooksApi } from "~/contract/webhooks";
import { WikiApi } from "~/contract/wiki";
import { WorkspacesApi } from "~/contract/workspaces";

export class FlintApi extends HttpApi.make("flint")
  .add(AttachmentsApi)
  .add(CommentsApi)
  .add(IssuesApi)
  .add(LabelsApi)
  .add(MeApi)
  .add(MembersApi)
  .add(PresenceApi)
  .add(ProjectsApi)
  .add(RealtimeApi)
  .add(SearchApi)
  .add(TokensApi)
  .add(TrashApi)
  .add(TriageApi)
  .add(WebhooksApi)
  .add(WikiApi)
  .add(WorkspacesApi)
  .middleware(Authentication)
  .prefix("/api/v1") {}

import { HttpApi } from "effect/http-api";

import { Authentication } from "~/contract/auth";
import { IssuesApi } from "~/contract/issues";
import { LabelsApi } from "~/contract/labels";
import { MeApi } from "~/contract/me";
import { MembersApi } from "~/contract/members";
import { PresenceApi } from "~/contract/presence";
import { ProjectsApi } from "~/contract/projects";
import { TokensApi } from "~/contract/tokens";
import { WorkspacesApi } from "~/contract/workspaces";

export class FlintApi extends HttpApi.make("flint")
  .add(IssuesApi)
  .add(LabelsApi)
  .add(MeApi)
  .add(MembersApi)
  .add(PresenceApi)
  .add(ProjectsApi)
  .add(TokensApi)
  .add(WorkspacesApi)
  .middleware(Authentication)
  .prefix("/api/v1") {}

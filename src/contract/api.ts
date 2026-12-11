import { HttpApi } from "effect/http-api";

import { Authentication } from "~/contract/auth";
import { IssuesApi } from "~/contract/issues";

export class FlintApi extends HttpApi.make("flint")
  .add(IssuesApi)
  .middleware(Authentication)
  .prefix("/api/v1") {}

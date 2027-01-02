import { Context } from "effect";
import { HttpApiMiddleware } from "effect/http-api";

import { errors } from "~/contract/errors";

export interface Actor {
  readonly readOnly?: boolean;
  readonly sessionId?: string;
  readonly tokenId?: string;
  readonly userId: string;
  readonly viaJev?: boolean;
  readonly workspaceIds?: readonly string[];
}

export class CurrentActor extends Context.Service<CurrentActor, Actor>()(
  "flint/CurrentActor"
) {}

export class Authentication extends HttpApiMiddleware.Service<
  Authentication,
  { provides: CurrentActor }
>()("flint/Authentication", {
  error: [
    errors.InvalidRequest,
    errors.Unauthorized,
    errors.Forbidden,
    errors.Conflict,
    errors.TooLarge,
    errors.UnsupportedMediaType,
    errors.Internal,
  ],
}) {}

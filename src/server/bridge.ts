import { Effect } from "effect";

import {
  Conflict,
  envelopeOf,
  Forbidden,
  InvalidRequest,
  isApiFailure,
  NotFound,
  RateLimited,
  statusOf,
  TooLarge,
} from "~/contract/errors";
import type { RealtimeEvent } from "~/lib/api-types";
import { ApiError } from "~/server/api.server";
import { refreshEmbedding } from "~/server/embeddings.server";
import type { EmbeddedKind } from "~/server/embeddings.server";
import {
  closeWorkspace,
  disconnect,
  publish,
  publishToUser,
} from "~/server/realtime.server";
import { deleteObjects } from "~/server/s3.server";

export const publishEvent = (workspaceId: string, event: RealtimeEvent) =>
  Effect.sync(() => {
    publish(workspaceId, event);
  });

export const publishToUserEvent = (userId: string, event: RealtimeEvent) =>
  Effect.sync(() => {
    publishToUser(userId, event);
  });

export const refreshEmbeddingLater = (kind: EmbeddedKind, id: string) =>
  Effect.sync(() => {
    void refreshEmbedding(kind, id);
  });

export const deleteStoredObjects = (keys: readonly string[]) =>
  keys.length === 0
    ? Effect.void
    : Effect.promise(async () => {
        await deleteObjects([...keys]);
      });

export const closeMemberStreams = (workspaceId: string, userId: string) =>
  Effect.sync(() => {
    disconnect(workspaceId, userId);
  });

export const closeWorkspaceStreams = (workspaceId: string) =>
  Effect.sync(() => {
    closeWorkspace(workspaceId);
  });

export const closeTokenStreams = (_tokenId: string) => Effect.void;

interface LegacyFailure {
  readonly code: string;
  readonly current?: unknown;
  readonly message: string;
  readonly status: number;
}

const toContract = ({ code, current, message, status }: LegacyFailure) => {
  const fields = { code, message };

  switch (status) {
    case 400: {
      return new InvalidRequest(fields);
    }

    case 403: {
      return new Forbidden(fields);
    }

    case 404: {
      return new NotFound(fields);
    }

    case 409: {
      return new Conflict(
        current === undefined ? fields : { ...fields, current }
      );
    }

    case 413: {
      return new TooLarge(fields);
    }

    case 429: {
      return new RateLimited(fields);
    }

    default: {
      return null;
    }
  }
};

interface Rejection {
  readonly contract: ReturnType<typeof toContract>;
  readonly reason: unknown;
}

const settle = ({ contract, reason }: Rejection) =>
  contract === null ? Effect.die(reason) : Effect.fail(contract);

export const legacyCall = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    catch: (reason): Rejection => {
      if (reason instanceof ApiError) {
        return { contract: toContract(reason), reason };
      }

      if (isApiFailure(reason)) {
        const status = statusOf[reason._tag];

        return {
          contract: toContract({ ...envelopeOf(reason).error, status }),
          reason,
        };
      }

      return { contract: null, reason };
    },
    try: run,
  }).pipe(Effect.catch(settle));

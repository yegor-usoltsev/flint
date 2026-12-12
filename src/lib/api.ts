import { queryOptions, useQuery } from "@tanstack/react-query";
import { Effect } from "effect";
import { HttpApiClient } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import { makeFlintClient, RequestHeaders, runFlint } from "~/contract/client";
import type { Failure, FlintClient } from "~/contract/client";
import type { ApiErrorBody } from "~/lib/api-types";
import { clearStoredDrafts } from "~/lib/draft-storage";
import { notifyError } from "~/lib/notify";
import { clearRecent } from "~/lib/recent";

export class ApiError extends Error {
  readonly code: string;
  readonly current: unknown;
  readonly status: number;

  constructor(status: number, error: ApiErrorBody["error"]) {
    super(error.message);
    this.name = "ApiError";
    this.code = error.code;
    this.current = error.current;
    this.status = status;
  }
}

export const isNotFound = (error: Error) =>
  error instanceof ApiError && error.status === 404;

let flintClient: FlintClient | undefined;

let urls:
  | ReturnType<typeof HttpApiClient.urlBuilder<typeof FlintApi>>
  | undefined;

export const apiUrl = () => (urls ??= HttpApiClient.urlBuilder(FlintApi));

const errorOf = (failure: Failure) => {
  if (failure.kind === "api") {
    return new ApiError(failure.status, failure.envelope.error);
  }

  if (failure.kind === "http") {
    return new ApiError(failure.status, {
      code: "http_error",
      message: `Request failed: ${failure.status}`,
    });
  }

  return failure.error;
};

export const flint = async <A, E>(
  call: (client: FlintClient) => Effect.Effect<A, E>,
  { expectedUser }: { expectedUser?: string } = {}
) => {
  flintClient ??= Effect.runSync(
    makeFlintClient(globalThis.location?.origin ?? "http://localhost")
  );

  return await runFlint(
    Effect.provideService(
      call(flintClient),
      RequestHeaders,
      expectedUser === undefined ? {} : { "X-Flint-User": expectedUser }
    ),
    errorOf
  );
};

export const meQuery = queryOptions({
  queryFn: async () => {
    try {
      return await flint((client) => client.me.get());
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        return null;
      }

      throw error;
    }
  },
  queryKey: ["me"],
});

export const useMe = () => useQuery(meQuery);

export const useUsername = () => useMe().data?.username ?? "";

export const signOut = async () => {
  try {
    const response = await fetch("/api/auth/logout", { method: "POST" });

    if (!response.ok) {
      throw new Error(`Request failed: ${response.status}`);
    }
  } catch (error) {
    notifyError("Not logged out")(
      error instanceof Error ? error : new Error(String(error))
    );

    return;
  }

  clearStoredDrafts();
  clearRecent();
  window.location.assign("/");
};

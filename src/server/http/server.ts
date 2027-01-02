import { Effect } from "effect";
import { HttpServerRequest } from "effect/http";

import { finishLogin, logout, startLogin } from "~/server/auth/oauth";
import { downloadFile } from "~/server/files";
import { authenticate } from "~/server/http/auth";
import { handleApi } from "~/server/http/handler";
import { healthResponse } from "~/server/http/health";
import { failureResponse, methodNotAllowed } from "~/server/http/respond";
import { receiveGiteaWebhook } from "~/server/integrations/gitea-webhook/receive";
import { mcpPath } from "~/server/mcp/http";
import type { ServerServices } from "~/server/runtime";
import { startServerRuntime } from "~/server/server-runtime";

interface Route {
  readonly handle: (
    request: Request,
    param: string
  ) => Effect.Effect<Response, unknown, ServerServices>;
  readonly method: "GET" | "POST";
  readonly path: RegExp;
  readonly writes: boolean;
}

const routes: readonly Route[] = [
  {
    handle: () => healthResponse,
    method: "GET",
    path: /^\/api\/health\/?$/iu,
    writes: false,
  },
  {
    handle: startLogin,
    method: "GET",
    path: /^\/api\/auth\/login\/?$/iu,
    writes: false,
  },
  {
    handle: finishLogin,
    method: "GET",
    path: /^\/api\/auth\/callback\/?$/iu,
    writes: true,
  },
  {
    handle: logout,
    method: "POST",
    path: /^\/api\/auth\/logout\/?$/iu,
    writes: true,
  },
  {
    handle: receiveGiteaWebhook,
    method: "POST",
    path: /^\/api\/webhooks\/gitea\/?$/iu,
    writes: true,
  },
  {
    handle: (request, fileId) =>
      Effect.flatMap(
        authenticate(HttpServerRequest.fromWeb(request)),
        (actor) => downloadFile(actor, fileId, request)
      ),
    method: "GET",
    path: /^\/files\/(?<param>[^/]+)\/?$/iu,
    writes: false,
  },
];

const decoded = (raw: string | undefined) => {
  try {
    return decodeURIComponent(raw ?? "");
  } catch {
    return null;
  }
};

const withoutBody = async (response: Response) => {
  await response.body?.cancel();

  return new Response(null, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
};

const run = async (route: Route, request: Request, param: string) => {
  const runtime = await startServerRuntime();

  return await runtime.runPromise(
    route.handle(request, param).pipe(Effect.catchCause(failureResponse)),
    route.writes ? undefined : { signal: request.signal }
  );
};

const answer = async (
  route: Route,
  request: Request,
  param: string
): Promise<Response> => {
  if (request.method === "HEAD" && route.method === "GET" && !route.writes) {
    return await withoutBody(
      await answer(route, new Request(request, { method: "GET" }), param)
    );
  }

  if (request.method === route.method) {
    return await run(route, request, param);
  }

  return request.method === "HEAD"
    ? await withoutBody(methodNotAllowed())
    : methodNotAllowed();
};

const isContractPath = (pathname: string) =>
  pathname === "/api/v1" ||
  pathname.startsWith("/api/v1/") ||
  pathname === mcpPath;

export const handleServer = async (
  request: Request
): Promise<Response | undefined> => {
  const { pathname } = new URL(request.url);

  if (isContractPath(pathname)) {
    return await handleApi(request);
  }

  const matched = routes
    .map((route) => {
      const match = route.path.exec(pathname);

      return {
        param: match === null ? null : decoded(match.groups?.["param"]),
        route,
      };
    })
    .find(({ param }) => param !== null);

  if (matched !== undefined && matched.param !== null) {
    return await answer(matched.route, request, matched.param);
  }

  return undefined;
};

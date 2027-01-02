import { Effect, Layer } from "effect";
import { constVoid } from "effect/Function";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import { AttachmentsHandlers } from "~/server/attachments/http";
import { CommentsHandlers } from "~/server/comments";
import { AuthenticationLive } from "~/server/http/auth";
import { finishResponse } from "~/server/http/compress";
import { IssuesHandlers } from "~/server/issues/http";
import { LabelsHandlers } from "~/server/labels";
import { MeHandlers } from "~/server/me";
import { MembersHandlers } from "~/server/members";
import { ProjectsHandlers } from "~/server/projects";
import { PresenceHandlers } from "~/server/realtime/presence";
import { RealtimeHandlers } from "~/server/realtime/stream";
import type { ServerRuntime } from "~/server/runtime";
import { SearchHandlers } from "~/server/search";
import { startServerRuntime } from "~/server/server-runtime";
import { TokensHandlers } from "~/server/tokens";
import { TrashHandlers } from "~/server/trash";
import { TriageHandlers } from "~/server/triage";
import { WebhooksHandlers } from "~/server/webhooks/http";
import { WikiHandlers } from "~/server/wiki/http";
import { WorkspacesHandlers } from "~/server/workspaces";

const routes: RegExp[] = [];

HttpApi.reflect(FlintApi, {
  onEndpoint: ({ endpoint }) => {
    const source = endpoint.path
      .split("/")
      .map((segment) =>
        segment.startsWith(":") ? "[^/]+" : RegExp.escape(segment)
      )
      .join("/");

    routes.push(new RegExp(`^${source}/?$`, "u"));
  },
  onGroup: constVoid,
});

export const ownsPath = (pathname: string) =>
  routes.some((pattern) => pattern.test(pathname));

const envelope = (status: number, code: string, message: string) =>
  HttpServerResponse.jsonUnsafe({ error: { code, message } }, { status });

const unmatched = HttpRouter.add("*", "/*", (request) =>
  Effect.sync(() =>
    ownsPath(request.url.split("?", 1)[0] ?? "")
      ? envelope(405, "method_not_allowed", "Method not allowed")
      : envelope(404, "not_found", "No such API endpoint")
  )
);

const ApiRoutes = Layer.mergeAll(
  HttpApiBuilder.layer(FlintApi),
  unmatched
).pipe(
  Layer.provide(
    Layer.mergeAll(
      AttachmentsHandlers,
      CommentsHandlers,
      IssuesHandlers,
      LabelsHandlers,
      MeHandlers,
      MembersHandlers,
      PresenceHandlers,
      ProjectsHandlers,
      RealtimeHandlers,
      SearchHandlers,
      TokensHandlers,
      TrashHandlers,
      TriageHandlers,
      WebhooksHandlers,
      WikiHandlers,
      WorkspacesHandlers
    )
  ),
  Layer.provide(AuthenticationLive)
);

const makeWebHandler = (runtime: ServerRuntime) =>
  HttpRouter.toWebHandler(
    ApiRoutes.pipe(
      Layer.provide(HttpServer.layerServices),
      Layer.provideMerge(Layer.effectContext(runtime.contextEffect))
    ),
    { disableLogger: true }
  );

interface Holder {
  module: symbol;
  runtime: ServerRuntime;
  web: ReturnType<typeof makeWebHandler>;
}

const thisModule = Symbol("flint/http/handler");

declare global {
  var flintApiHandler: Holder | undefined;
}

const webHandler = async () => {
  const runtime = await startServerRuntime();
  const current = globalThis.flintApiHandler;

  if (current?.runtime === runtime && current.module === thisModule) {
    return current.web;
  }

  const web = makeWebHandler(runtime);

  globalThis.flintApiHandler = { module: thisModule, runtime, web };
  void current?.web.dispose();

  return web;
};

const withWikiPath = (request: Request) => {
  const url = new URL(request.url);
  const segments = url.pathname.split("/");
  const page = segments.slice(0, 6).join("/");

  if (
    segments.length <= 7 ||
    !page.startsWith("/api/v1/workspaces/") ||
    segments[5] !== "wiki"
  ) {
    return request;
  }

  url.pathname = `${page}/${segments.slice(6).join("%2F")}`;

  return new Request(url, request);
};

const withEnvelope = (response: Response) =>
  response.status === 404 && !response.headers.has("content-type")
    ? Response.json(
        { error: { code: "not_found", message: "No such API endpoint" } },
        { status: 404 }
      )
    : response;

export const handleApi = async (request: Request): Promise<Response> => {
  if (request.method === "HEAD") {
    const response = await handleApi(new Request(request, { method: "GET" }));

    await response.body?.cancel();

    return new Response(null, {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    });
  }

  const web = await webHandler();

  return await finishResponse(
    request,
    withEnvelope(await web.handler(withWikiPath(request)))
  );
};

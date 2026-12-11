import { Effect, Layer } from "effect";
import { constVoid } from "effect/Function";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import { AuthenticationLive } from "~/server/http/auth";
import { finishResponse } from "~/server/http/compress";
import { IssuesHandlers } from "~/server/issues/http";
import { LabelsHandlers } from "~/server/labels";
import { MeHandlers } from "~/server/me";
import { MembersHandlers } from "~/server/members";
import { PresenceHandlers } from "~/server/presence";
import { ProjectsHandlers } from "~/server/projects";
import { startServerRuntime } from "~/server/runtime";
import type { ServerRuntime } from "~/server/runtime";
import { TokensHandlers } from "~/server/tokens";
import { WorkspacesHandlers } from "~/server/workspaces";

const routes: { method: string; pattern: RegExp }[] = [];

HttpApi.reflect(FlintApi, {
  onEndpoint: ({ endpoint }) => {
    const source = endpoint.path
      .split("/")
      .map((segment) =>
        segment.startsWith(":") ? "[^/]+" : RegExp.escape(segment)
      )
      .join("/");

    routes.push({
      method: endpoint.method,
      pattern: new RegExp(`^${source}/?$`, "u"),
    });
  },
  onGroup: constVoid,
});

export const ownsPath = (pathname: string) =>
  routes.some(({ pattern }) => pattern.test(pathname));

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
      IssuesHandlers,
      LabelsHandlers,
      MeHandlers,
      MembersHandlers,
      PresenceHandlers,
      ProjectsHandlers,
      TokensHandlers,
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
  runtime: ServerRuntime;
  web: ReturnType<typeof makeWebHandler>;
}

declare global {
  var flintApiHandler: Holder | undefined;
}

const webHandler = async () => {
  const runtime = await startServerRuntime();
  const current = globalThis.flintApiHandler;

  if (current?.runtime === runtime) {
    return current.web;
  }

  const web = makeWebHandler(runtime);

  globalThis.flintApiHandler = { runtime, web };
  void current?.web.dispose();

  return web;
};

export const handleApi = async (request: Request) => {
  const web = await webHandler();

  return await finishResponse(request, await web.handler(request));
};

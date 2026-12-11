import { spyOn } from "bun:test";

import { Schema } from "effect";

import { createSession } from "~/server/auth/sessions";
import { signIn } from "~/server/auth/users";
import { handleApi } from "~/server/http/handler";

import { db } from "./db";
import { runTest } from "./runtime";
import { drainDeletions } from "./s3";
import { is, looseStruct } from "./schema";

const giteaIds = new Map<string, number>();

export const resetDatabase = async () => {
  giteaIds.clear();
  await drainDeletions();

  const tables = await db<{ tablename: string }[]>`
    select tablename from pg_tables
    where schemaname = 'public' and tablename <> 'schema_migrations'
  `;

  await db.unsafe(
    `truncate ${tables.map(({ tablename }) => JSON.stringify(tablename)).join(", ")} cascade`
  );
};

export const addGiteaUser = (username: string) => {
  const key = username.toLowerCase();
  const id = giteaIds.get(key) ?? 1000 + giteaIds.size;

  giteaIds.set(key, id);

  return id;
};

const fakeGiteaUsers = async (input: RequestInfo | URL) => {
  const url = new URL(input instanceof Request ? input.url : input);

  const name = /^\/api\/v1\/users\/(?<name>[^/]+)$/u.exec(url.pathname)
    ?.groups?.["name"];

  const login = decodeURIComponent(name ?? "").toLowerCase();

  const id =
    url.origin === "http://gitea.test" ? giteaIds.get(login) : undefined;

  return await Promise.resolve(
    id === undefined
      ? Response.json({ message: "not found" }, { status: 404 })
      : Response.json({ id, login })
  );
};

export const stubGiteaUsers = () =>
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(fakeGiteaUsers, { preconnect: fetch.preconnect })
  );

export const createUser = async (username: string) =>
  await runTest(
    signIn({
      avatarUrl: "",
      email: `${username}@example.test`,
      giteaId: String(addGiteaUser(username)),
      name: username,
      username,
    })
  );

export const sessionCookieFor = async (userId: string) => {
  const cookie = await runTest(createSession(userId));

  return cookie.split(";")[0] ?? "";
};

type Handler = (context: {
  params: Record<string, string>;
  request: Request;
}) => Response | Promise<Response>;

interface ServerRoute {
  options: { server?: { handlers?: object } };
}

export const callRoute = async (
  route: ServerRoute,
  request: Request,
  params: Record<string, string> = {}
) => {
  const handlers = new Map<string, Handler>(
    Object.entries(route.options.server?.handlers ?? {})
  );

  const handler = handlers.get(request.method) ?? handlers.get("ANY");

  if (handler === undefined) {
    throw new Error(`No ${request.method} handler`);
  }

  return await handler({ params, request });
};

export const appRequest = (path: string, init: RequestInit = {}) =>
  new Request(new URL(path, "http://flint.test"), init);

const RouteModuleSchema = looseStruct({
  Route: looseStruct({
    options: looseStruct({
      server: Schema.optional(
        looseStruct({
          handlers: Schema.optional(Schema.Record(Schema.String, Schema.Any)),
        })
      ),
    }),
  }),
});

const segmentRank = (segment: string | undefined) => {
  if (segment === undefined) {
    return -1;
  }

  if (segment === "$") {
    return 2;
  }

  return segment.startsWith("$") ? 1 : 0;
};

const bySpecificity = (a: string[], b: string[]) => {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = segmentRank(a[index]) - segmentRank(b[index]);

    if (difference !== 0) {
      return difference;
    }
  }

  return 0;
};

const loadApiRoutes = async () => {
  const directory = `${import.meta.dir}/../src/routes/api`;

  const files = [...new Bun.Glob("**/*.ts").scanSync(directory)].filter(
    (file) => !file.endsWith(".test.ts")
  );

  const routes = await Promise.all(
    files.map(async (file) => {
      const module: unknown = await import(`${directory}/${file}`);

      if (!is(RouteModuleSchema, module)) {
        throw new Error(`${file} exports no route`);
      }

      const segments = ["api", ...file.slice(0, -".ts".length).split("/")];

      if (segments.at(-1) === "index") {
        segments.pop();
      }

      return { route: module.Route, segments };
    })
  );

  return routes.toSorted((a, b) => bySpecificity(a.segments, b.segments));
};

let apiRoutes: ReturnType<typeof loadApiRoutes> | undefined;

const matchPath = (segments: string[], parts: string[]) => {
  const params: Record<string, string> = {};

  for (const [index, segment] of segments.entries()) {
    const part = parts[index];

    if (segment === "$") {
      params["_splat"] = parts.slice(index).map(decodeURIComponent).join("/");

      return params;
    }

    if (part === undefined) {
      return null;
    }

    if (segment.startsWith("$")) {
      params[segment.slice(1)] = decodeURIComponent(part);
    } else if (segment !== part) {
      return null;
    }
  }

  return segments.length === parts.length ? params : null;
};

export const fetchApi = async (request: Request) => {
  if (new URL(request.url).pathname.startsWith("/api/v1/")) {
    return await handleApi(request);
  }

  apiRoutes ??= loadApiRoutes();

  const parts = new URL(request.url).pathname.split("/").slice(1);

  const routes = await apiRoutes;

  const [match] = routes.flatMap(({ route, segments }) => {
    const params = matchPath(segments, parts);

    return params === null ? [] : [{ params, route }];
  });

  if (match === undefined) {
    throw new Error(`No route for ${request.url}`);
  }

  return await callRoute(match.route, request, match.params);
};

const authHeaders = (auth: string) =>
  new Headers(
    auth.startsWith("Bearer ")
      ? { authorization: auth }
      : { cookie: auth, "sec-fetch-site": "same-origin" }
  );

export const sendApi = async (
  auth: string,
  method: string,
  path: string,
  { body }: { body?: object; params?: Record<string, string> } = {}
) => {
  const headers = authHeaders(auth);

  if (body !== undefined) {
    headers.set("content-type", "application/json");
  }

  const response = await fetchApi(
    appRequest(path, {
      body: body === undefined ? null : JSON.stringify(body),
      headers,
      method,
    })
  );

  const json: unknown =
    response.status === 204 ? undefined : await response.json();

  return { body: json, status: response.status };
};

export const callApi = async (
  route: ServerRoute,
  auth: string,
  method: string,
  path: string,
  { body, params }: { body?: object; params?: Record<string, string> } = {}
) => {
  const headers = authHeaders(auth);

  if (body !== undefined) {
    headers.set("content-type", "application/json");
  }

  const response = await callRoute(
    route,
    appRequest(path, {
      body: body === undefined ? null : JSON.stringify(body),
      headers,
      method,
    }),
    params
  );

  const json: unknown =
    response.status === 204 ? undefined : await response.json();

  return { body: json, status: response.status };
};

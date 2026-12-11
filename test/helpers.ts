import { spyOn } from "bun:test";

import { createSession } from "~/server/auth/sessions";
import { signIn } from "~/server/auth/users";
import { handleServer } from "~/server/http/server";

import { db } from "./db";
import { runTest } from "./runtime";
import { drainDeletions } from "./s3";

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

export const appRequest = (path: string, init: RequestInit = {}) =>
  new Request(new URL(path, "http://flint.test"), init);

export const fetchApi = async (request: Request) => {
  const response = await handleServer(request);

  if (response === undefined) {
    throw new Error(`No server route for ${request.url}`);
  }

  return response;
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

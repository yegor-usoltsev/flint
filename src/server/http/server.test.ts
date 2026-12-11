import { beforeEach, expect, test } from "bun:test";

import { handleServer } from "~/server/http/server";

import { db } from "../../../test/db";
import {
  appRequest,
  createUser,
  resetDatabase,
  sessionCookieFor,
} from "../../../test/helpers";

beforeEach(async () => {
  await resetDatabase();
});

const statusOf = async (path: string, init: RequestInit = {}) => {
  const response = await handleServer(appRequest(path, init));

  return response?.status ?? null;
};

test("server paths match without regard to case or a trailing slash, as the framework routes did", async () => {
  expect(
    await Promise.all(
      ["/api/health", "/API/HEALTH", "/api/health/", "/Api/Health/"].map(
        async (path) => await statusOf(path)
      )
    )
  ).toEqual([200, 200, 200, 200]);
  expect(await statusOf("/API/AUTH/LOGIN")).toBe(302);
});

test("a HEAD request answers the GET status and headers without a body, and 405 where there is no GET", async () => {
  const health = await handleServer(
    appRequest("/api/health", { method: "HEAD" })
  );

  expect(health?.status).toBe(200);
  expect(health?.headers.get("cache-control")).toBe("no-store");
  expect(health?.body).toBeNull();
  expect(await statusOf("/api/auth/logout", { method: "HEAD" })).toBe(405);
  expect(await statusOf("/api/webhooks/gitea", { method: "HEAD" })).toBe(405);
});

test("malformed and unknown paths are left to the framework", async () => {
  expect(
    await Promise.all(
      [
        "/files/%ZZ",
        "/files/a/b",
        "/files/",
        "/api/nope",
        "/api/auth/nope",
        "/nope",
      ].map(async (path) => await statusOf(path))
    )
  ).toEqual([null, null, null, null, null, null]);
});

test("a write runs to the end when its client goes away, and a read stops", async () => {
  const cookie = await sessionCookieFor(await createUser("alice"));
  const gone = AbortSignal.abort();

  const logout = await handleServer(
    appRequest("/api/auth/logout", {
      headers: { cookie, "sec-fetch-site": "same-origin" },
      method: "POST",
      signal: gone,
    })
  );

  expect(logout?.status).toBe(204);
  expect(await db`select 1 from sessions`).toHaveLength(0);

  const read = handleServer(
    appRequest(`/files/${Bun.randomUUIDv7()}`, {
      headers: { cookie: await sessionCookieFor(await createUser("bob")) },
      signal: gone,
    })
  );

  expect(await read.then(() => "answered").catch(() => "stopped")).toBe(
    "stopped"
  );
});

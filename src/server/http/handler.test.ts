import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";

import { createIssue } from "~/server/issues/legacy";
import { createProject } from "~/server/projects.server";
import { createWorkspace } from "~/server/workspaces.server";

import {
  appRequest,
  createUser,
  fetchApi,
  resetDatabase,
  sendApi,
  sessionCookieFor,
  stubGiteaUsers,
} from "../../../test/helpers";

beforeEach(async () => {
  await resetDatabase();
  stubGiteaUsers();
});

afterEach(() => {
  mock.restore();
});

const setup = async () => {
  const userId = await createUser("alice");
  const actor = { userId };

  await createWorkspace(actor, { name: "Acme", slug: "acme" });
  await createProject(actor, "acme", { color: "blue", key: "ENG", name: "E" });

  return { actor, alice: await sessionCookieFor(userId), userId };
};

const sameOrigin = (cookie: string) => ({
  cookie,
  "sec-fetch-site": "same-origin",
});

test("an issue list is gzipped above 1 KB, never cached and carries its total", async () => {
  const { actor, alice } = await setup();

  await Promise.all(
    Array.from(
      { length: 8 },
      async (_, index) =>
        await createIssue(actor, "ENG", { title: `Issue ${index}` })
    )
  );

  const list = async (headers: Record<string, string>) =>
    await fetchApi(
      appRequest("/api/v1/projects/ENG/issues?limit=5", {
        headers: { cookie: alice, ...headers },
      })
    );

  const gzipped = await list({ "accept-encoding": "gzip" });
  const plain = await list({});

  const body: unknown = JSON.parse(
    new TextDecoder().decode(Bun.gunzipSync(await gzipped.bytes()))
  );

  expect(gzipped.headers.get("content-encoding")).toBe("gzip");
  expect(gzipped.headers.get("vary")).toBe("Accept-Encoding");
  expect(gzipped.headers.get("x-total-count")).toBe("8");
  expect(gzipped.headers.get("cache-control")).toBe("no-store");
  expect(plain.headers.get("content-encoding")).toBeNull();
  expect(plain.headers.get("x-total-count")).toBe("8");
  expect(body).toEqual(await plain.json());
  expect(body).toHaveLength(5);
});

test("validation errors answer 400 with the check's own message (FLN-76)", async () => {
  const { alice } = await setup();

  type Body = Record<string, number | string>;

  const post = async (body: Body) =>
    await sendApi(alice, "POST", "/api/v1/projects/ENG/issues", { body });

  const cases: [Body, string][] = [
    [{}, "Title is required"],
    [{ title: "   " }, "Title is required"],
    [{ title: "x".repeat(501) }, "Title must be at most 500 characters"],
    [{ title: 5 }, "Title must be text"],
    [{ assigneeId: "me", title: "x" }, "The assignee id must be a UUID"],
    [{ priority: 9, title: "x" }, "Priority must be 0 (none) to 4 (low)"],
    [{ sortKey: "a-b", title: "x" }, "Invalid sort key"],
  ];

  const answers = await Promise.all(
    cases.map(async ([body]) => await post(body))
  );

  expect(answers).toEqual(
    cases.map(([, message]) => ({
      body: { error: { code: "invalid_request", message } },
      status: 400,
    }))
  );

  expect(
    await sendApi(alice, "GET", "/api/v1/projects/ENG/issues?limit=0")
  ).toEqual({
    body: {
      error: {
        code: "invalid_request",
        message: "limit must be between 1 and 1000",
      },
    },
    status: 400,
  });
});

test("a body that is not JSON or is too large is rejected before the handler", async () => {
  const { alice } = await setup();

  const send = async (body: string) =>
    await fetchApi(
      appRequest("/api/v1/projects/ENG/issues", {
        body,
        headers: { ...sameOrigin(alice), "content-type": "application/json" },
        method: "POST",
      })
    );

  const notJson = await send("{");
  const huge = await send(JSON.stringify({ title: "x".repeat(5_000_000) }));

  expect(notJson.status).toBe(400);
  expect(await notJson.json()).toEqual({
    error: { code: "invalid_request", message: "Request body must be JSON" },
  });
  expect(huge.status).toBe(413);
  expect(await huge.json()).toEqual({
    error: { code: "too_large", message: "Request body is too large" },
  });
});

test("cookie writes keep the same-origin and expected-user checks", async () => {
  const { actor, alice } = await setup();
  const bob = await createUser("bob");
  const issue = await createIssue(actor, "ENG", { title: "Guarded" });

  const patch = async (headers: Record<string, string>) =>
    await fetchApi(
      appRequest(`/api/v1/issues/${issue.key}`, {
        body: JSON.stringify({ title: "Changed" }),
        headers: { "content-type": "application/json", ...headers },
        method: "PATCH",
      })
    );

  const crossSite = await patch({
    cookie: alice,
    "sec-fetch-site": "cross-site",
  });

  const otherUser = await patch({ ...sameOrigin(alice), "X-Flint-User": bob });
  const anonymous = await patch({});

  expect(crossSite.status).toBe(403);
  expect(await crossSite.json()).toMatchObject({
    error: { code: "forbidden" },
  });
  expect(otherUser.status).toBe(409);
  expect(await otherUser.json()).toMatchObject({
    error: { code: "user_changed" },
  });
  expect(anonymous.status).toBe(401);
  expect(await anonymous.json()).toEqual({
    error: { code: "unauthorized", message: "Sign in required" },
  });
  expect(
    await sendApi(alice, "GET", `/api/v1/issues/${issue.key}`)
  ).toMatchObject({ body: { title: "Guarded" } });
});

test("an unexpected defect answers a logged 500 with the envelope", async () => {
  const { alice } = await setup();
  const lines: string[] = [];

  spyOn(process.stdout, "write").mockImplementation((line) => {
    lines.push(String(line));

    return true;
  });
  spyOn(Bun, "randomUUIDv7").mockImplementation(() => {
    throw new Error("boom");
  });

  const response = await sendApi(alice, "POST", "/api/v1/projects/ENG/issues", {
    body: { title: "Crash" },
  });

  mock.restore();

  expect(response).toEqual({
    body: { error: { code: "internal", message: "Internal server error" } },
    status: 500,
  });
  expect(
    lines.some((line) => line.includes('"msg":"API request failed"'))
  ).toBe(true);
});

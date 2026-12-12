import { expect, spyOn, test } from "bun:test";

import { HttpApiClient } from "effect/http-api";

import { FlintApi } from "~/contract/api";
import { ApiError, apiUrl, flint, isNotFound } from "~/lib/api";
import type { Workspace } from "~/lib/api-types";

import { flint as cliFlint } from "../../cli/client.ts";

test("typed queries reach the URL", () => {
  const urls = HttpApiClient.urlBuilder(FlintApi);

  expect(
    urls.search.search({
      params: { slug: "acme" },
      query: { mode: "fts", q: "login" },
    })
  ).toBe("/api/v1/workspaces/acme/search?mode=fts&q=login");
  expect(
    urls.issues.listProject({
      params: { key: "ENG" },
      query: { label: ["bug", "ui"], status: ["todo"] },
    })
  ).toBe("/api/v1/projects/ENG/issues?label=bug&label=ui&status=todo");
});

test("dot segments never reach a request path", async () => {
  const fetches = spyOn(globalThis, "fetch");

  for (const username of [".", ".."]) {
    expect(() =>
      apiUrl().members.remove({ params: { slug: "acme", username } })
    ).toThrow("Invalid path parameter");
    expect(
      // oxlint-disable-next-line no-await-in-loop -- Each name is checked on its own.
      await flint((client) =>
        client.members.remove({ params: { slug: "acme", username } })
      )
        .then(() => false)
        .catch(isNotFound)
    ).toBe(true);
  }

  expect(fetches).not.toHaveBeenCalled();
  fetches.mockRestore();

  expect(() =>
    apiUrl().wiki.get({ params: { path: "..", slug: "acme" } })
  ).toThrow("Invalid path parameter");
  expect(
    apiUrl().wiki.get({
      params: { path: "docs/../../../me/tokens", slug: "acme" },
    })
  ).toBe("/api/v1/workspaces/acme/wiki/docs%2F..%2F..%2F..%2Fme%2Ftokens");
  expect(
    apiUrl().members.remove({ params: { slug: "acme", username: "a..b" } })
  ).toBe("/api/v1/workspaces/acme/members/a..b");
});

const caught = (error: Error) => error;

test("a success body outside the contract is a defect, while a request the contract rejects stays a 400", async () => {
  const spy = spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ unexpected: true })
  );

  const broken = await flint((client) =>
    client.workspaces.get({ params: { slug: "acme" } })
  ).catch(caught);

  const invalid = await flint((client) =>
    client.workspaces.create({ payload: { name: "", slug: "acme" } })
  ).catch(caught);

  spy.mockRestore();

  expect(broken).toBeInstanceOf(Error);
  expect(broken).not.toBeInstanceOf(ApiError);
  expect(broken instanceof Error ? broken.message : "").toContain(
    "outside the API contract"
  );
  expect(invalid).toMatchObject({ name: "ApiError", status: 400 });
});

test("the web client sends no path that leaves its endpoint", async () => {
  const spy = spyOn(globalThis, "fetch").mockResolvedValue(Response.json([]));

  for (const issueKey of [
    "..",
    ".",
    "%2E%2E",
    "..\\workspaces\\acme",
    ". ",
    "..\u0000",
    "\t.\t.",
  ]) {
    spy.mockClear();

    // oxlint-disable-next-line no-await-in-loop -- Each key is checked on its own.
    await flint((client) =>
      client.attachments.listIssue({ params: { issueKey } })
    ).catch(() => null);

    for (const [input] of spy.mock.calls) {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        "http://localhost"
      );

      expect(url.pathname).toBe(
        `/api/v1/issues/${encodeURIComponent(issueKey)}/attachments`
      );
    }
  }

  for (const dotted of ["..", "."]) {
    expect(
      // oxlint-disable-next-line no-await-in-loop -- Each key is checked on its own.
      await flint((client) =>
        client.attachments.listIssue({ params: { issueKey: dotted } })
      )
        .then(() => false)
        .catch(isNotFound)
    ).toBe(true);
  }

  spy.mockClear();

  await flint((client) =>
    client.search.search({ params: { slug: "acme" }, query: { q: "../x" } })
  ).catch(() => null);

  expect(spy).toHaveBeenCalledTimes(1);
  expect(
    apiUrl().search.search({ params: { slug: "acme" }, query: { q: "../x" } })
  ).toBe("/api/v1/workspaces/acme/search?q=..%2Fx");
  spy.mockRestore();
});

const acme: Workspace = {
  color: "blue",
  id: "01a10000-0000-7000-8000-000000000001",
  logoUrl: null,
  name: "Acme",
  role: "admin",
  slug: "acme",
};

const sentBodies = async (send: (form: FormData) => Promise<Workspace>) => {
  const spy = spyOn(globalThis, "fetch").mockResolvedValue(Response.json(acme));

  const form = new FormData();

  form.set("file", new File(["x"], "logo.png", { type: "image/png" }));
  await send(form);

  const [input, init] = spy.mock.calls[0] ?? [];

  spy.mockRestore();

  return {
    form,
    body: init?.body,
    contentType: new Headers(init?.headers).get("content-type"),
    url: input instanceof Request ? input.url : String(input),
  };
};

test("web and CLI clients send FormData bodies as multipart", async () => {
  const web = await sentBodies(
    async (payload) =>
      await flint((client) =>
        client.workspaces.setLogo({ params: { slug: "acme" }, payload })
      )
  );

  const cli = await sentBodies(
    async (payload) =>
      await cliFlint({ token: "t", url: "http://flint.test" }, (client) =>
        client.workspaces.setLogo({ params: { slug: "acme" }, payload })
      )
  );

  expect(web).toEqual({
    body: web.form,
    contentType: null,
    form: web.form,
    url: "http://localhost/api/v1/workspaces/acme/logo",
  });
  expect(cli).toMatchObject({
    body: cli.form,
    contentType: null,
    url: "http://flint.test/api/v1/workspaces/acme/logo",
  });
});

const padded = (text: string) => `  ${text}  `;

const rejection = (error: Error) => error;

const sentPayload = async ([input, init]: Parameters<typeof fetch>) => {
  if (init?.body === undefined || init.body === null) {
    const url = input instanceof Request ? input.url : String(input);

    return Object.fromEntries(new URL(url).searchParams);
  }

  const parsed: unknown = JSON.parse(await new Response(init.body).text());

  return parsed;
};

test("the typed client accepts what the server accepts after normalizing, and sends it normalized", async () => {
  const spy = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));

  const calls = [
    flint((client) =>
      client.labels.create({
        params: { slug: "acme" },
        payload: { color: "blue", name: padded("x".repeat(40)) },
      })
    ),
    flint((client) =>
      client.workspaces.create({
        payload: { name: padded("Acme"), slug: padded("Acme-Team") },
      })
    ),
    flint((client) =>
      client.projects.create({
        params: { slug: "acme" },
        payload: { color: "blue", key: padded("eng"), name: "Eng" },
      })
    ),
    flint((client) =>
      client.members.add({
        params: { slug: "acme" },
        payload: { username: padded("@alice") },
      })
    ),
    flint((client) =>
      client.issues.create({
        params: { key: "ENG" },
        payload: { title: padded("t".repeat(500)) },
      })
    ),
    flint((client) =>
      client.search.search({
        params: { slug: "acme" },
        query: { q: padded("q".repeat(200)) },
      })
    ),
  ];

  await Promise.all(calls.map(async (call) => await call.catch(() => null)));

  const sent = await Promise.all(spy.mock.calls.map(sentPayload));

  spy.mockRestore();

  expect(sent).toEqual([
    { color: "blue", name: "x".repeat(40) },
    { name: "Acme", slug: "acme-team" },
    { color: "blue", key: "ENG", name: "Eng" },
    { username: "alice" },
    { title: "t".repeat(500) },
    { q: "q".repeat(200) },
  ]);

  const tooLong = await flint((client) =>
    client.labels.create({
      params: { slug: "acme" },
      payload: { color: "blue", name: padded("x".repeat(41)) },
    })
  )
    .then(() => null)
    .catch(rejection);

  expect(tooLong).toMatchObject({
    code: "invalid_request",
    message: "Name must be at most 40 characters",
    status: 400,
  });
});

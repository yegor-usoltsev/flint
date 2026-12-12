import { expect, test } from "bun:test";

import { H3 } from "h3";

import apiError from "~/server/routes/api-error";
import entry from "~/server/routes/entry";

const defaultHandler = () => ({ body: "default", status: 599 });

const server = () => {
  const app = new H3({
    onError: async (error, event) =>
      // SAFETY: Nitro's generated app returns a Response from onError, which h3 accepts; its types only name a plain object.
      (await apiError(error, event, { defaultHandler })) ??
      new Response("default", { status: 599 }),
  });

  app.use(entry);
  app.get("/page/**", () => new Response("page"));

  return app;
};

test("a malformed path under /api/v1 answers the JSON not_found envelope, as the route would", async () => {
  const response = await server().fetch(
    new Request("http://flint.test/api/v1/projects/%zz")
  );

  expect(response.status).toBe(404);
  expect(response.headers.get("content-type")).toStartWith("application/json");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({
    error: { code: "not_found", message: "No such API endpoint" },
  });
});

test("a malformed path outside /api/v1 keeps the framework's own error", async () => {
  const response = await server().fetch(
    new Request("http://flint.test/page/%zz")
  );

  expect(response.status).toBe(599);
  expect(await response.text()).toBe("default");
});

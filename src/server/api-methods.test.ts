import { expect, test } from "bun:test";

import { appRequest, fetchApi } from "../../test/helpers";

test.each([
  ["/api/auth/callback", "POST"],
  ["/api/auth/login", "POST"],
  ["/api/auth/logout", "GET"],
  ["/api/auth/logout", "HEAD"],
  ["/api/health", "POST"],
  ["/api/health", "OPTIONS"],
  ["/api/webhooks/gitea", "GET"],
  ["/api/webhooks/gitea", "PUT"],
  ["/files/01a26205-834e-7002-b41b-4d66a220b753", "POST"],
] as const)("%s rejects %s with the JSON envelope", async (path, method) => {
  const response = await fetchApi(appRequest(path, { method }));

  expect(response.status).toBe(405);
  expect(response.headers.get("content-type")).toStartWith("application/json");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(
    method === "HEAD" ? await response.text() : await response.json()
  ).toEqual(
    method === "HEAD"
      ? ""
      : { error: { code: "method_not_allowed", message: "Method not allowed" } }
  );
});

import { beforeEach, expect, mock, spyOn, test } from "bun:test";

import { Schema, Effect } from "effect";

import { failureResponse } from "~/server/http/respond";

import { db } from "../../test/db";
import {
  appRequest,
  createUser,
  fetchApi,
  resetDatabase,
  sessionCookieFor,
} from "../../test/helpers";
import { createWorkspace } from "../../test/promises";
import { hub, runTest } from "../../test/runtime";
import { intendUploads, s3 } from "../../test/s3";
import { looseStruct, parse } from "../../test/schema";

beforeEach(resetDatabase);

const postToken = async (headers: Record<string, string>, body: string) =>
  await fetchApi(
    appRequest("/api/v1/me/tokens", {
      body,
      headers: { "content-type": "application/json", ...headers },
      method: "POST",
    })
  );

const getMe = async (headers: Record<string, string>) =>
  await fetchApi(appRequest("/api/v1/me", { headers }));

const sameOrigin = { "sec-fetch-site": "same-origin" };

test("session writes can require the account that owns a draft", async () => {
  const alice = await createUser("alice");
  const bob = await createUser("bob");
  const cookie = await sessionCookieFor(alice);

  const rejected = await postToken(
    { cookie, ...sameOrigin, "X-Flint-User": bob },
    JSON.stringify({ name: "wrong account" })
  );

  expect(rejected.status).toBe(409);
  expect(await rejected.json()).toMatchObject({
    error: { code: "user_changed" },
  });
  expect(await db`select id from api_tokens`).toHaveLength(0);

  const accepted = await postToken(
    { cookie, ...sameOrigin, "X-Flint-User": alice },
    JSON.stringify({ name: "same account" })
  );

  expect(accepted.status).toBe(201);
  const read = await getMe({ cookie, "X-Flint-User": bob });

  expect(read.status).toBe(200);
});

const CreatedSchema = looseStruct({
  id: Schema.String,
  prefix: Schema.String,
  token: Schema.String,
});

const createToken = async (cookie: string, name: string) => {
  const response = await postToken(
    { cookie, ...sameOrigin },
    JSON.stringify({ name })
  );

  expect(response.status).toBe(201);

  return parse(CreatedSchema, await response.json());
};

const revokeToken = async (cookie: string, id: string) =>
  await fetchApi(
    appRequest(`/api/v1/me/tokens/${id}`, {
      headers: { cookie, ...sameOrigin },
      method: "DELETE",
    })
  );

test("requests without credentials get the error envelope", async () => {
  const response = await getMe({});

  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({
    error: { code: "unauthorized", message: "Sign in required" },
  });
});

test("an API token is shown once and authenticates as its user", async () => {
  const cookie = await sessionCookieFor(await createUser("alice"));

  const { token, ...listed } = await createToken(cookie, "laptop");

  expect(token).toStartWith("flint_");
  expect(listed.prefix).toBe(token.slice(0, 14));

  const list = await fetchApi(
    appRequest("/api/v1/me/tokens", { headers: { cookie } })
  );

  expect(await list.json()).toEqual([listed]);

  const me = await getMe({ authorization: `Bearer ${token}` });

  expect(await me.json()).toMatchObject({ username: "alice" });

  const viaToken = await postToken(
    { authorization: `Bearer ${token}`, "X-Flint-User": "another account" },
    JSON.stringify({ name: "from cli" })
  );

  expect(viaToken.status).toBe(201);
});

test("token usage is recorded at most once per minute", async () => {
  const cookie = await sessionCookieFor(await createUser("alice"));
  const { id, token } = await createToken(cookie, "usage");
  const headers = { authorization: `Bearer ${token}` };

  const usage = async () => {
    const [row] = await db<{ used: string | null }[]>`
      select last_used_at::text as used from api_tokens where id = ${id}
    `;

    return row?.used;
  };

  expect(await usage()).toBeNull();
  const initial = await getMe(headers);

  expect(initial.status).toBe(200);

  const first = await usage();

  expect(first).toBeString();

  const burst = await Promise.all(
    Array.from({ length: 8 }, async () => await getMe(headers))
  );

  expect(burst.every((response) => response.status === 200)).toBe(true);
  expect(await usage()).toBe(first);

  await db`
    update api_tokens set last_used_at = now() - interval '2 minutes'
    where id = ${id}
  `;

  const old = await usage();

  const refreshed = await getMe(headers);

  expect(refreshed.status).toBe(200);
  expect(await usage()).not.toBe(old);
});

test("a revoked or unknown token is rejected", async () => {
  const cookie = await sessionCookieFor(await createUser("alice"));

  const { id, token } = await createToken(cookie, "ci");
  const revoked = await revokeToken(cookie, id);

  expect(revoked.status).toBe(204);
  expect(await getMe({ authorization: `Bearer ${token}` })).toHaveProperty(
    "status",
    401
  );
  expect(await getMe({ authorization: "Bearer flint_nope" })).toHaveProperty(
    "status",
    401
  );
  expect(await getMe({ authorization: "Basic abc", cookie })).toHaveProperty(
    "status",
    401
  );
});

test("revoking a token by its id in capitals still closes its streams at once", async () => {
  const userId = await createUser("alice");
  const cookie = await sessionCookieFor(userId);
  const { id } = await createToken(cookie, "ci");

  const workspace = await createWorkspace(
    { userId },
    {
      name: "Acme",
      slug: "acme",
    }
  );

  await runTest(hub.subscribe({ tokenId: id, userId }, workspace.id));

  expect(hub.subscribers().some(({ tokenId }) => tokenId === id)).toBe(true);
  const revoked = await revokeToken(cookie, id.toUpperCase());

  expect(revoked.status).toBe(204);
  expect(hub.subscribers().some(({ tokenId }) => tokenId === id)).toBe(false);
});

test("users cannot see or revoke each other's tokens", async () => {
  const alice = await sessionCookieFor(await createUser("alice"));
  const bob = await sessionCookieFor(await createUser("bob"));

  const { id } = await createToken(alice, "a");

  const list = await fetchApi(
    appRequest("/api/v1/me/tokens", { headers: { cookie: bob } })
  );

  const revoke = await revokeToken(bob, id);

  expect(await list.json()).toEqual([]);
  expect(revoke.status).toBe(404);
  expect(await revoke.json()).toMatchObject({ error: { code: "not_found" } });
});

test("cookie writes need a same-origin request", async () => {
  const cookie = await sessionCookieFor(await createUser("alice"));
  const body = JSON.stringify({ name: "x" });

  const rejected: Record<string, string>[] = [
    { cookie, "sec-fetch-site": "cross-site" },
    { cookie, "sec-fetch-site": "same-site" },
    { cookie, origin: "http://evil.test" },
    { cookie },
  ];

  for (const headers of rejected) {
    // oxlint-disable-next-line no-await-in-loop -- Each case is checked in turn.
    const response = await postToken(headers, body);

    expect(response.status).toBe(403);
    // oxlint-disable-next-line no-await-in-loop -- Each case is checked in turn.
    expect(await response.json()).toMatchObject({
      error: { code: "forbidden" },
    });
  }

  expect(
    await postToken({ cookie, origin: "http://flint.test" }, body)
  ).toHaveProperty("status", 201);
});

test("invalid input maps to invalid_request", async () => {
  const cookie = await sessionCookieFor(await createUser("alice"));
  const headers = { cookie, ...sameOrigin };
  const notJson = await postToken(headers, "{");
  const blankName = await postToken(headers, JSON.stringify({ name: " " }));

  expect(notJson.status).toBe(400);
  expect(await notJson.json()).toMatchObject({
    error: { code: "invalid_request" },
  });
  expect(blankName.status).toBe(400);
  expect(await blankName.json()).toMatchObject({
    error: { code: "invalid_request" },
  });
});

test("an unexpected failure inside a server route answers the internal envelope", async () => {
  const userId = await createUser("alice");
  const cookie = await sessionCookieFor(userId);

  const workspace = await createWorkspace(
    { userId },
    { name: "Acme", slug: "acme" }
  );

  const id = Bun.randomUUIDv7();

  await intendUploads([`${workspace.id}/${id}`]);
  await db`
    insert into attachments (
      id, workspace_id, uploader_id, storage_key, filename, content_type,
      size_bytes
    ) values (
      ${id}, ${workspace.id}, ${userId}, ${`${workspace.id}/${id}`}, 'x.txt',
      'text/plain', 1
    )
  `;

  spyOn(s3, "file").mockImplementation(() => {
    throw new Error("boom");
  });

  const response = await fetchApi(
    appRequest(`/files/${id}`, {
      headers: { cookie, "sec-fetch-site": "same-origin" },
    })
  );

  mock.restore();

  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({
    error: { code: "internal", message: "Internal server error" },
  });
});

test("unexpected errors and unknown endpoints keep the envelope", async () => {
  const crash = await runTest(
    Effect.flatMap(Effect.exit(Effect.die(new Error("boom"))), (exit) =>
      exit._tag === "Failure" ? failureResponse(exit.cause) : Effect.never
    )
  );

  const unknown = await fetchApi(appRequest("/api/v1/nope"));

  const wrongMethod = await fetchApi(
    appRequest("/api/v1/me", { method: "PUT" })
  );

  expect(crash.status).toBe(500);
  expect(await crash.json()).toEqual({
    error: { code: "internal", message: "Internal server error" },
  });
  expect(unknown.status).toBe(404);
  expect(await unknown.json()).toMatchObject({ error: { code: "not_found" } });
  expect(wrongMethod.status).toBe(405);
  expect(await wrongMethod.json()).toMatchObject({
    error: { code: "method_not_allowed" },
  });
});

test("JSON over 1 KB is gzipped for clients that accept it", async () => {
  const cookie = await sessionCookieFor(await createUser("alice"));

  await Promise.all(
    Array.from(
      { length: 12 },
      async (_, index) => await createToken(cookie, `token ${index}`)
    )
  );

  const list = async (headers: Record<string, string>) =>
    await fetchApi(
      appRequest("/api/v1/me/tokens", { headers: { cookie, ...headers } })
    );

  const gzipped = await list({ "accept-encoding": "gzip, deflate, br, zstd" });
  const plain = await list({});
  const refused = await list({ "accept-encoding": "gzip;q=0, identity" });
  const small = await getMe({ "accept-encoding": "gzip", cookie });

  const body: unknown = JSON.parse(
    new TextDecoder().decode(Bun.gunzipSync(await gzipped.bytes()))
  );

  expect(gzipped.headers.get("content-encoding")).toBe("gzip");
  expect(gzipped.headers.get("vary")).toBe("Accept-Encoding");
  expect(gzipped.headers.get("cache-control")).toBe("no-store");
  expect(body).toEqual(await plain.json());
  expect(body).toHaveLength(12);
  expect(plain.headers.get("content-encoding")).toBeNull();
  expect(refused.headers.get("content-encoding")).toBeNull();
  expect(small.headers.get("content-encoding")).toBeNull();
  expect(await small.json()).toMatchObject({ username: "alice" });
});

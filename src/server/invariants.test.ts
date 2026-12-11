import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";

import { Schema } from "effect";

import { config, restoreConfig } from "../../test/config";
import { db } from "../../test/db";
import {
  appRequest,
  createUser,
  fetchApi,
  resetDatabase,
  sessionCookieFor,
  stubGiteaUsers,
} from "../../test/helpers";
import { drainDeletions, s3, sweepStorage } from "../../test/s3";
import { looseStruct, parse } from "../../test/schema";

const openStreams: AbortController[] = [];

beforeEach(async () => {
  await resetDatabase();
  stubGiteaUsers();
});

afterEach(() => {
  for (const controller of openStreams.splice(0)) {
    controller.abort();
  }

  mock.restore();
  restoreConfig();
});

const authHeaders = (auth: string | null): Record<string, string> => {
  if (auth === null) {
    return {};
  }

  return auth.startsWith("Bearer ")
    ? { authorization: auth }
    : { cookie: auth, "sec-fetch-site": "same-origin" };
};

type JsonBody = Record<string, number | string | string[] | null>;

const call = async (
  auth: string | null,
  method: string,
  path: string,
  body?: JsonBody
) => {
  const headers = new Headers(authHeaders(auth));

  if (body !== undefined) {
    headers.set("content-type", "application/json");
  }

  return await fetchApi(
    appRequest(path, {
      body: body === undefined ? null : JSON.stringify(body),
      headers,
      method,
    })
  );
};

const anyString: unknown = expect.any(String);

const ErrorSchema = Schema.Struct({
  error: looseStruct({ code: Schema.String, message: Schema.String }),
});

const IdSchema = looseStruct({ id: Schema.String });

const IssueSchema = looseStruct({
  id: Schema.String,
  key: Schema.String,
  title: Schema.String,
  version: Schema.Number,
});

const jsonOf = async <S extends Schema.ConstraintDecoder<unknown>>(
  response: Response,
  schema: S
) => parse(schema, await response.json());

const setup = async () => {
  const aliceId = await createUser("alice");
  const bobId = await createUser("bob");
  const alice = await sessionCookieFor(aliceId);
  const bob = await sessionCookieFor(bobId);

  expect(
    await call(alice, "POST", "/api/v1/workspaces", {
      name: "Acme",
      slug: "acme",
    })
  ).toHaveProperty("status", 201);
  expect(
    await call(alice, "POST", "/api/v1/workspaces/acme/members", {
      role: "member",
      username: "bob",
    })
  ).toHaveProperty("status", 201);
  expect(
    await call(alice, "POST", "/api/v1/workspaces/acme/projects", {
      color: "blue",
      key: "ENG",
      name: "Engineering",
    })
  ).toHaveProperty("status", 201);

  return { alice, aliceId, bob, bobId };
};

const createIssue = async (auth: string, title: string) => {
  const response = await call(auth, "POST", "/api/v1/projects/ENG/issues", {
    title,
  });

  expect(response.status).toBe(201);

  return await jsonOf(response, IssueSchema);
};

const createToken = async (cookie: string, name: string) => {
  const response = await call(cookie, "POST", "/api/v1/me/tokens", { name });

  expect(response.status).toBe(201);

  return await jsonOf(
    response,
    looseStruct({ id: Schema.String, token: Schema.String })
  );
};

type Chunk = string | null;

const timedOut = Symbol("timed out");

const EventSchema = Schema.Record(Schema.String, Schema.Unknown);

const openStream = async (auth: string, slug = "acme") => {
  const controller = new AbortController();

  openStreams.push(controller);

  const response = await fetchApi(
    appRequest(`/api/v1/workspaces/${slug}/stream`, {
      headers: authHeaders(auth),
      signal: controller.signal,
    })
  );

  const reader = response.body
    ?.pipeThrough(new TextDecoderStream())
    .getReader();

  const slots: PromiseWithResolvers<Chunk>[] = [];
  let received = 0;
  let cursor = 0;

  const slot = (index: number) => {
    slots[index] ??= Promise.withResolvers<Chunk>();

    return slots[index];
  };

  const pump = async (): Promise<void> => {
    const result = await reader?.read().catch(() => null);

    if (result?.done === false) {
      slot(received).resolve(result.value);
      received += 1;
      await pump();

      return;
    }

    slot(received).resolve(null);
  };

  void pump();

  const readChunk = async (ms: number): Promise<Chunk | typeof timedOut> => {
    const chunk = await Promise.race([
      slot(cursor).promise,
      Bun.sleep(ms).then((): typeof timedOut => timedOut),
    ]);

    if (chunk !== null && chunk !== timedOut) {
      cursor += 1;
    }

    return chunk;
  };

  const nextData = async (
    ms = 1000
  ): Promise<typeof EventSchema.Type | null | typeof timedOut> => {
    const chunk = await readChunk(ms);

    if (chunk === null || chunk === timedOut) {
      return chunk;
    }

    const data = /^data: (?<json>.*)$/mu.exec(chunk)?.groups?.["json"];

    return data === undefined
      ? await nextData(ms)
      : parse(EventSchema, JSON.parse(data));
  };

  const endsWithin = async (ms = 1000): Promise<boolean> => {
    const data = await nextData(ms);

    if (data === null) {
      return true;
    }

    return data === timedOut ? false : await endsWithin(ms);
  };

  return {
    abort: () => {
      controller.abort();
    },
    endsWithin,
    nextData,
    readChunk,
    response,
  };
};

test("unknown /api/v1 paths answer a JSON 404 for any method and caller", async () => {
  const { alice } = await setup();

  for (const [auth, method, path] of [
    [null, "GET", "/api/v1/nope"],
    [alice, "POST", "/api/v1/workspaces/acme/nope"],
    [null, "DELETE", "/api/v1/a/b/c"],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- Each path is checked in turn.
    const response = await call(auth, method, path);

    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toStartWith(
      "application/json"
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    // oxlint-disable-next-line no-await-in-loop -- Each path is checked in turn.
    expect(await response.json()).toEqual({
      error: { code: "not_found", message: "No such API endpoint" },
    });
  }
});

test("known API paths answer 405 for other methods before checking credentials", async () => {
  for (const [method, path] of [
    ["PUT", "/api/v1/me"],
    ["DELETE", "/api/v1/workspaces"],
    ["PATCH", "/api/v1/workspaces/acme/stream"],
    ["POST", "/api/v1/projects/ENG/issue-counts"],
    ["PUT", "/api/v1/issues/ENG-1/comments"],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- Each path is checked in turn.
    const response = await call(null, method, path);

    expect(response.status).toBe(405);
    expect(response.headers.get("cache-control")).toBe("no-store");
    // oxlint-disable-next-line no-await-in-loop -- Each path is checked in turn.
    expect(await response.json()).toEqual({
      error: { code: "method_not_allowed", message: "Method not allowed" },
    });
  }
});

test("success and error responses keep their status, envelope and no-store", async () => {
  const { alice } = await setup();
  const issue = await createIssue(alice, "Envelope");

  const created = await call(alice, "POST", "/api/v1/workspaces/acme/labels", {
    color: "red",
    name: "Urgent",
  });

  const label = await jsonOf(created.clone(), IdSchema);
  const deleted = await call(alice, "DELETE", `/api/v1/labels/${label.id}`);
  const me = await call(alice, "GET", "/api/v1/me");

  expect(created.status).toBe(201);
  expect(me.status).toBe(200);
  expect(deleted.status).toBe(204);
  expect(deleted.headers.get("content-type")).toBeNull();
  expect(await deleted.text()).toBe("");

  for (const response of [created, me, deleted]) {
    expect(response.headers.get("cache-control")).toBe("no-store");
  }

  await call(alice, "PATCH", `/api/v1/issues/${issue.key}`, {
    title: "Won",
    version: 1,
  });

  const notJson = await fetchApi(
    appRequest("/api/v1/me/tokens", {
      body: "{",
      headers: authHeaders(alice),
      method: "POST",
    })
  );

  const crossSite = await fetchApi(
    appRequest("/api/v1/workspaces/acme/labels", {
      body: JSON.stringify({ color: "red", name: "X" }),
      headers: {
        "content-type": "application/json",
        cookie: alice,
        "sec-fetch-site": "cross-site",
      },
      method: "POST",
    })
  );

  const errors = [
    [notJson, 400, "invalid_request", "Request body must be JSON"],
    [await call(null, "GET", "/api/v1/me"), 401, "unauthorized", null],
    [crossSite, 403, "forbidden", null],
    [await call(alice, "GET", "/api/v1/projects/NOPE"), 404, "not_found", null],
    [
      await call(alice, "PATCH", `/api/v1/issues/${issue.key}`, {
        title: "Lost",
        version: 1,
      }),
      409,
      "conflict",
      null,
    ],
    [
      await call(alice, "POST", "/api/v1/workspaces/acme/labels", {
        color: "red",
        name: "x".repeat(5 * 1024 * 1024),
      }),
      413,
      "too_large",
      "Request body is too large",
    ],
  ] as const;

  for (const [response, status, code, message] of errors) {
    // oxlint-disable-next-line no-await-in-loop -- Each response is checked in turn.
    const body = await jsonOf(response, ErrorSchema);

    expect({ code: body.error.code, status: response.status }).toEqual({
      code,
      status,
    });
    expect(response.headers.get("content-type")).toStartWith(
      "application/json"
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(Object.keys(body.error).toSorted()).toEqual(
      status === 409 ? ["code", "current", "message"] : ["code", "message"]
    );

    if (message !== null) {
      expect(body.error.message).toBe(message);
    }
  }
});

test("more racing edits of one issue than pool connections: one wins, the rest get 409 with the winner", async () => {
  const { alice, bob } = await setup();
  const issue = await createIssue(alice, "Race");

  const responses = await Promise.all(
    Array.from(
      { length: 25 },
      async (_, index) =>
        await call(
          index % 2 === 0 ? alice : bob,
          "PATCH",
          `/api/v1/issues/${issue.key}`,
          { title: `Edit ${index}`, version: 1 }
        )
    )
  );

  const bodies = await Promise.all(
    responses.map(async (response) => {
      const body: unknown = await response.json();

      return { body, status: response.status };
    })
  );

  const winners = bodies.filter(({ status }) => status === 200);
  const losers = bodies.filter(({ status }) => status === 409);

  expect(winners).toHaveLength(1);
  expect(losers).toHaveLength(24);
  expect(winners[0]?.body).toMatchObject({ version: 2 });

  for (const loser of losers) {
    expect(loser.body).toEqual({
      error: {
        code: "conflict",
        current: winners[0]?.body,
        message: anyString,
      },
    });
  }
});

test("more concurrent writes than pool connections all commit", async () => {
  const { alice, bob } = await setup();

  const label = await jsonOf(
    await call(alice, "POST", "/api/v1/workspaces/acme/labels", {
      color: "red",
      name: "Load",
    }),
    IdSchema
  );

  const issues = await Promise.all(
    Array.from(
      { length: 15 },
      async (_, index) => await createIssue(alice, `Load ${index}`)
    )
  );

  const responses = await Promise.all(
    issues.flatMap((issue, index) => [
      call(
        index % 2 === 0 ? alice : bob,
        "PATCH",
        `/api/v1/issues/${issue.key}`,
        {
          labelIds: [label.id],
          priority: 2,
        }
      ),
      call(bob, "POST", `/api/v1/issues/${issue.key}/comments`, {
        body: `Comment ${index}`,
      }),
    ])
  );

  expect(
    responses.map(({ status }) => status).toSorted((a, b) => a - b)
  ).toEqual([
    ...Array.from({ length: 15 }, () => 200),
    ...Array.from({ length: 15 }, () => 201),
  ]);

  const list = await call(alice, "GET", "/api/v1/projects/ENG/issues");

  const listed = await jsonOf(
    list,
    Schema.Array(looseStruct({ labelIds: Schema.Array(Schema.String) }))
  );

  expect(listed.every(({ labelIds }) => labelIds.includes(label.id))).toBe(
    true
  );
});

test("failed writes publish no realtime event", async () => {
  const { alice } = await setup();
  const issue = await createIssue(alice, "Quiet");
  const stream = await openStream(alice);

  expect(stream.response.status).toBe(200);

  await call(alice, "PATCH", `/api/v1/issues/${issue.key}`, { title: "Once" });

  expect(await stream.nextData()).toMatchObject({ id: issue.id });

  expect(
    await call(alice, "PATCH", `/api/v1/issues/${issue.key}`, {
      title: "Stale",
      version: 1,
    })
  ).toHaveProperty("status", 409);
  expect(
    await call(alice, "PATCH", `/api/v1/issues/${issue.key}`, {
      labelIds: [Bun.randomUUIDv7()],
    })
  ).toHaveProperty("status", 400);
  expect(
    await call(alice, "PATCH", `/api/v1/issues/${issue.key}`, {
      assigneeId: Bun.randomUUIDv7(),
    })
  ).toHaveProperty("status", 400);

  expect(await stream.nextData(200)).toBe(timedOut);

  await call(alice, "PATCH", `/api/v1/issues/${issue.key}`, { title: "Kept" });

  expect(await stream.nextData()).toMatchObject({
    fields: ["title"],
    issue: { title: "Kept", version: 3 },
  });
});

test("past STREAMS_PER_USER a stream answers 429 at once, and aborting one frees its slot", async () => {
  const { bob } = await setup();

  config.streamsPerUser = 2;

  const first = await openStream(bob);
  const second = await openStream(bob);
  const started = performance.now();
  const third = await openStream(bob);

  expect(performance.now() - started).toBeLessThan(250);
  expect([first.response.status, second.response.status]).toEqual([200, 200]);
  expect(third.response.status).toBe(429);
  expect(JSON.parse(String(await third.readChunk(1000)))).toMatchObject({
    error: { code: "rate_limited" },
  });

  first.abort();

  const reopened = await openStream(bob);
  const past = await openStream(bob);

  expect(reopened.response.status).toBe(200);
  expect(past.response.status).toBe(429);
});

test("removing a member closes all of that member's streams and nobody else's", async () => {
  const { alice, bob } = await setup();
  const { token } = await createToken(bob, "agent");
  const bobSession = await openStream(bob);
  const bobToken = await openStream(`Bearer ${token}`);
  const aliceStream = await openStream(alice);

  expect(
    await call(alice, "DELETE", "/api/v1/workspaces/acme/members/bob")
  ).toHaveProperty("status", 204);

  expect(await bobSession.endsWithin()).toBe(true);
  expect(await bobToken.endsWithin()).toBe(true);
  expect(await aliceStream.nextData()).toMatchObject({ entity: "member" });
  expect(await aliceStream.nextData(200)).toBe(timedOut);
});

test("after one session logs out, another session of the same user keeps receiving", async () => {
  const { alice, aliceId, bob } = await setup();
  const otherSession = await sessionCookieFor(aliceId);
  const other = await openStream(otherSession);

  const logout = await fetchApi(
    appRequest("/api/auth/logout", {
      headers: authHeaders(alice),
      method: "POST",
    })
  );

  expect(logout.status).toBe(204);

  const issue = await createIssue(bob, "After logout");

  expect(await other.nextData()).toMatchObject({ id: issue.id });
});

const multipart = async (file: File) => {
  const form = new FormData();

  form.set("file", file);

  const body = new Uint8Array(await new Response(form).arrayBuffer());
  const [delimiter = ""] = new TextDecoder().decode(body).split("\r\n", 1);

  return {
    body,
    headers: {
      "content-length": String(body.byteLength),
      "content-type": `multipart/form-data; boundary=${delimiter.slice(2)}`,
    },
  };
};

const upload = async (
  auth: string,
  body: BodyInit,
  headers: Record<string, string>
) =>
  await fetchApi(
    appRequest("/api/v1/issues/ENG-1/attachments", {
      body,
      headers: { ...headers, ...authHeaders(auth) },
      method: "POST",
    })
  );

test("past UPLOADS_PER_USER an upload answers 429 at once", async () => {
  const { alice } = await setup();

  await createIssue(alice, "Files");
  config.uploadsPerUser = 1;

  const { body, headers } = await multipart(
    new File(["notes\n"], "a.txt", { type: "text/plain" })
  );

  const gate = Promise.withResolvers<undefined>();
  const reading = Promise.withResolvers<undefined>();
  let pulls = 0;

  const held = upload(
    alice,
    new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        pulls += 1;

        if (pulls === 1) {
          controller.enqueue(body.slice(0, 10));

          return;
        }

        reading.resolve(undefined);
        await gate.promise;
        controller.enqueue(body.slice(10));
        controller.close();
      },
    }),
    headers
  );

  await reading.promise;

  const started = performance.now();
  const refused = await upload(alice, body, headers);

  expect(performance.now() - started).toBeLessThan(250);
  expect(refused.status).toBe(429);
  expect(await refused.json()).toMatchObject({
    error: { code: "rate_limited" },
  });

  gate.resolve(undefined);

  const accepted = await held;

  expect(accepted.status).toBe(201);

  const { id } = await jsonOf(accepted, IdSchema);

  expect(
    await call(alice, "DELETE", `/api/v1/attachments/${id}`)
  ).toHaveProperty("status", 204);
});

const storedUnder = async (prefix: string) => {
  const page = await s3.list({ prefix });

  return (page.contents ?? []).map(({ key }) => key);
};

test("the storage sweep deletes a deleted workspace's files whose S3 delete failed", async () => {
  const { alice } = await setup();

  await createIssue(alice, "Files");

  const workspace = await jsonOf(
    await call(alice, "GET", "/api/v1/workspaces/acme"),
    IdSchema
  );

  const prefix = `${workspace.id}/`;

  const { body, headers } = await multipart(
    new File(["notes\n"], "a.txt", { type: "text/plain" })
  );

  try {
    expect(await upload(alice, body, headers)).toHaveProperty("status", 201);
    expect(await storedUnder(prefix)).toHaveLength(1);

    spyOn(s3, "delete").mockRejectedValue(new Error("S3 is down"));

    expect(
      await call(alice, "DELETE", "/api/v1/workspaces/acme")
    ).toHaveProperty("status", 204);
    await drainDeletions();
    expect(await storedUnder(prefix)).toHaveLength(1);

    const queued = await db<
      { attempts: number }[]
    >`select attempts from object_deletions`;

    expect([...queued]).toEqual([{ attempts: 1 }]);

    mock.restore();
    await sweepStorage();

    expect(await storedUnder(prefix)).toEqual([]);
  } finally {
    mock.restore();

    const leftovers = await storedUnder(prefix);

    await Promise.all(
      leftovers.map(async (key) => {
        await s3.delete(key);
      })
    );
  }
});

test("FLN-66: a stream stops at once after its session logs out or its token is revoked, while another session still receives", async () => {
  const { alice, aliceId, bob } = await setup();
  const otherSession = await sessionCookieFor(aliceId);
  const agent = await createToken(otherSession, "agent");
  const tokenStream = await openStream(`Bearer ${agent.token}`);
  const sessionStream = await openStream(alice);
  const otherStream = await openStream(otherSession);

  expect(
    await call(otherSession, "DELETE", `/api/v1/me/tokens/${agent.id}`)
  ).toHaveProperty("status", 204);
  expect(
    await fetchApi(
      appRequest("/api/auth/logout", {
        headers: authHeaders(alice),
        method: "POST",
      })
    )
  ).toHaveProperty("status", 204);

  const issue = await createIssue(bob, "Private");

  expect(await otherStream.nextData()).toMatchObject({ id: issue.id });
  expect(await tokenStream.nextData()).toBeNull();
  expect(await sessionStream.nextData()).toBeNull();
});

test("a username Gitea would reject, with a trailing or doubled separator, fails validation before any lookup", async () => {
  const { alice } = await setup();

  const answers = await Promise.all(
    ["bob-", "bo..b", "-bob"].map(async (username) => {
      const response = await call(
        alice,
        "POST",
        "/api/v1/workspaces/acme/members",
        { role: "member", username }
      );

      const body: unknown = await response.json();

      return { body, status: response.status };
    })
  );

  expect(new Set(answers.map((answer) => JSON.stringify(answer)))).toEqual(
    new Set([
      JSON.stringify({
        body: {
          error: { code: "invalid_request", message: "Enter a Gitea username" },
        },
        status: 400,
      }),
    ])
  );
});

test("FLN-76: a validation error message is plain text without the × marker or the field path", async () => {
  const { alice } = await setup();

  const response = await call(
    alice,
    "POST",
    "/api/v1/workspaces/acme/members",
    {
      role: "member",
      username: "bad name!",
    }
  );

  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: { code: "invalid_request", message: "Enter a Gitea username" },
  });
});

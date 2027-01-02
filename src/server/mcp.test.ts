import { afterEach, beforeEach, expect, mock, test } from "bun:test";

import { Effect, Layer, Schema } from "effect";
import { McpClient, McpProtocol, McpSchema } from "effect/ai";
import { FetchHttpClient } from "effect/http";

import {
  appRequest,
  createUser,
  fetchApi,
  resetDatabase,
  sendApi,
  sessionCookieFor,
  stubGiteaUsers,
} from "../../test/helpers";
import {
  addMember,
  createIssue,
  createProject,
  createToken,
  createWorkspace,
  putPage,
  updateIssue,
} from "../../test/promises";
import { looseStruct, parse } from "../../test/schema";

const mcpUrl = "http://flint.test/api/mcp";

beforeEach(async () => {
  await resetDatabase();
  stubGiteaUsers();
});

afterEach(() => {
  mock.restore();
});

const setup = async () => {
  const root = { userId: await createUser("root") };
  const alice = { userId: await createUser("alice") };

  await createWorkspace(root, { name: "Acme", slug: "acme" });
  await createWorkspace(root, { name: "Globex", slug: "globex" });
  await addMember(root, "acme", { role: "member", username: "alice" });
  await createProject(root, "acme", {
    color: "blue",
    key: "ENG",
    name: "Engineering",
  });
  await createProject(root, "globex", { color: "red", key: "OPS", name: "O" });
  await createIssue(root, "OPS", { title: "Secret" });

  const full = await createToken(alice, { name: "full" });

  const readOnly = await createToken(alice, {
    name: "read only",
    readOnly: true,
  });

  return { alice, full: full.token, readOnly: readOnly.token };
};

const appFetch = Layer.succeed(
  FetchHttpClient.Fetch,
  Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) =>
      await fetchApi(new Request(input, init)),
    { preconnect: fetch.preconnect }
  )
);

type Call = (
  name: string,
  args?: Readonly<Record<string, Schema.Json>>
) => Promise<Schema.Json>;

const answerOf = (result: McpSchema.CallToolResult) => {
  const [first] = result.content;

  return result.isError === true && first?.type === "text"
    ? first.text
    : parse(Schema.Json, result.structuredContent);
};

const withMcp = async (
  token: string,
  use: (call: Call, tools: readonly string[]) => Promise<void>,
  protocol: McpProtocol.ProtocolAdapter<McpClient.ProtocolVersion> = McpProtocol.v2026_07_28
) => {
  const client = McpClient.layerHttp({
    protocol,
    headers: { authorization: `Bearer ${token}` },
    name: "test",
    url: mcpUrl,
    version: "1",
  }).pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(appFetch));

  await Effect.runPromise(
    Effect.gen(function* () {
      const { callTool, listTools } = yield* McpClient.McpClient;
      const tools = yield* listTools();

      const call: Call = async (name, args = {}) =>
        await Effect.runPromise(
          callTool({
            arguments: args,
            tool: new McpSchema.Tool({ inputSchema: { type: "object" }, name }),
          }).pipe(
            Effect.map(answerOf),
            Effect.catch(({ message }) => Effect.succeed(message))
          )
        );

      yield* Effect.promise(async () => {
        await use(
          call,
          tools.map(({ name }) => name)
        );
      });
    }).pipe(Effect.provide(client))
  );
};

const readTools = [
  "list_workspaces",
  "get_project",
  "list_issues",
  "get_issue",
  "search",
  "list_wiki_pages",
  "get_wiki_page",
];

const writeTools = [
  "create_issue",
  "update_issue",
  "add_comment",
  "put_wiki_page",
];

test.each([
  McpProtocol.v2026_07_28,
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
])(
  "a client of protocol $protocolVersion lists and calls tools",
  async (protocol) => {
    const { full } = await setup();

    await withMcp(
      full,
      async (call, tools) => {
        expect(tools).toEqual([...readTools, ...writeTools]);
        expect(await call("get_issue", { issue: "ENG-1" })).toBe(
          "Issue ENG-1 not found"
        );
      },
      protocol
    );
  }
);

test("an agent finds its project, files an issue, works on it and comments", async () => {
  const { alice, full } = await setup();

  await withMcp(full, async (call) => {
    expect(await call("list_workspaces")).toEqual({
      workspaces: [
        {
          name: "Acme",
          projects: [{ key: "ENG", name: "Engineering", openIssues: 0 }],
          slug: "acme",
        },
      ],
    });
    expect(await call("get_project", { project: "ENG" })).toMatchObject({
      labels: ["Bug", "Feature", "Improvement"],
      members: ["alice", "root"],
      statuses: [
        { category: "backlog", name: "Backlog" },
        { category: "unstarted", name: "Todo" },
        { category: "started", name: "In Progress" },
        { category: "started", name: "In Review" },
        { category: "completed", name: "Done" },
        { category: "canceled", name: "Canceled" },
      ],
      workspace: "acme",
    });

    expect(
      await call("create_issue", {
        assignee: "@Root",
        description: "- [ ] Reproduce",
        labels: ["bug"],
        priority: "high",
        project: "ENG",
        status: "todo",
        title: "Crash on save",
      })
    ).toMatchObject({
      assignee: "root",
      key: "ENG-1",
      labels: ["Bug"],
      priority: "high",
      status: "Todo",
      url: "http://flint.test/acme/issue/ENG-1",
      version: 1,
    });
    expect(
      await call("update_issue", {
        addLabels: ["Feature"],
        assignee: "me",
        issue: "ENG-1",
        removeLabels: ["Bug"],
        status: "In Progress",
      })
    ).toMatchObject({
      assignee: "alice",
      description: "- [ ] Reproduce",
      labels: ["Feature"],
      priority: "high",
      status: "In Progress",
    });

    await call("add_comment", { body: "Found it", issue: "ENG-1" });

    expect(await call("get_issue", { issue: "ENG-1" })).toMatchObject({
      comments: [{ author: "alice", body: "Found it" }],
      description: "- [ ] Reproduce",
      version: 2,
    });
    expect(
      await call("update_issue", { assignee: "None", issue: "ENG-1" })
    ).toMatchObject({ assignee: null });
  });

  expect(
    await sendApi(
      await sessionCookieFor(alice.userId),
      "GET",
      "/api/v1/issues/ENG-1/comments"
    )
  ).toMatchObject({ body: [{ viaApi: true }] });
});

test("list_issues filters, pages and names one scope", async () => {
  const { alice, full } = await setup();

  for (const title of ["First", "Second", "Third"]) {
    // oxlint-disable-next-line no-await-in-loop -- Issues get their numbers in order.
    await createIssue(alice, "ENG", {
      priority: title === "First" ? 1 : 0,
      title,
    });
  }

  await withMcp(full, async (call) => {
    expect(
      await call("list_issues", { limit: 2, workspace: "acme" })
    ).toMatchObject({
      issues: [{ key: "ENG-3" }, { key: "ENG-2" }],
      total: 3,
    });
    expect(
      await call("list_issues", { limit: 2, offset: 2, project: "ENG" })
    ).toMatchObject({ issues: [{ key: "ENG-1" }], total: 3 });
    expect(
      await call("list_issues", { priority: ["urgent", "low"], project: "ENG" })
    ).toMatchObject({ issues: [{ key: "ENG-1", priority: "urgent" }] });
    expect(
      await call("search", { query: "second", workspace: "acme" })
    ).toMatchObject({ issues: [{ key: "ENG-2" }], pages: [] });

    const scope = "Pass either project or workspace";

    expect(await call("list_issues")).toBe(scope);
    expect(
      await call("list_issues", { project: "ENG", workspace: "acme" })
    ).toBe(scope);
  });
});

test("an agent writes wiki pages without losing an edit made in between", async () => {
  const { alice, full } = await setup();
  const page = { path: "guides/deploy", workspace: "acme" };

  await withMcp(full, async (call) => {
    expect(
      await call("put_wiki_page", { ...page, baseRevision: 0, body: "# One" })
    ).toEqual({
      revision: 1,
      url: "http://flint.test/acme/wiki/guides/deploy",
    });
    expect(
      await call("put_wiki_page", { ...page, baseRevision: 0, body: "# New" })
    ).toBe("guides/deploy already exists");

    const root = { userId: await createUser("root") };

    await putPage(root, { path: page.path, slug: "acme" }, { body: "# Two" });

    expect(
      await call("put_wiki_page", { ...page, baseRevision: 1, body: "# Old" })
    ).toBe("guides/deploy changed since revision 1");
    expect(await call("get_wiki_page", page)).toMatchObject({
      body: "# Two",
      revision: 2,
      title: "Deploy",
      updatedBy: "root",
    });
    expect(
      await call("list_wiki_pages", { prefix: "guides/", workspace: "acme" })
    ).toMatchObject({ pages: [{ kind: "page", path: "guides/deploy" }] });
  });

  await createIssue(alice, "ENG", { description: "one", title: "Shared" });
  await updateIssue(alice, "ENG-1", { description: "two" });

  await withMcp(full, async (call) => {
    const change = { description: "three", issue: "ENG-1" };

    expect(await call("update_issue", change)).toBe(
      "A new description needs the version that get_issue returned"
    );
    expect(await call("update_issue", { ...change, version: 1 })).toBe(
      "ENG-1 changed since version 1"
    );
    expect(await call("update_issue", { ...change, version: 2 })).toMatchObject(
      { description: "three", version: 3 }
    );
  });
});

test("an unknown name lists the ones that exist, and what the user cannot see does not exist", async () => {
  const { full } = await setup();

  await withMcp(full, async (call) => {
    const issue = { project: "ENG", title: "Crash" };

    expect(await call("create_issue", { ...issue, labels: ["crash"] })).toBe(
      "Unknown label “crash”; known: Bug, Feature, Improvement"
    );
    expect(await call("create_issue", { ...issue, assignee: "mallory" })).toBe(
      "Unknown member “mallory”; known: alice, root"
    );
    expect(
      await call("create_issue", { ...issue, status: "Doing" })
    ).toStartWith("Unknown status “Doing”; known: Backlog, Todo");
    expect(await call("create_issue", { ...issue, title: " " })).toContain(
      "Title is required"
    );
    expect(
      await call("create_issue", {
        ...issue,
        labels: Array.from({ length: 101 }, () => "Bug"),
      })
    ).toContain("at most 100");
    expect(await call("list_issues", { project: "ENG" })).toMatchObject({
      total: 0,
    });
    expect(await call("get_issue", { issue: "OPS-1" })).toBe(
      "Issue OPS-1 not found"
    );
    expect(await call("create_issue", { ...issue, project: "OPS" })).toBe(
      "Project OPS not found"
    );
    expect(await call("list_issues", { workspace: "globex" })).toBe(
      "Workspace not found"
    );
  });
});

test("a read-only token sees and runs only the tools that read", async () => {
  const { alice, readOnly } = await setup();

  await createIssue(alice, "ENG", { title: "Shared" });

  await withMcp(readOnly, async (call, tools) => {
    expect(tools).toEqual(readTools);

    const attempts = await Promise.all([
      call("create_issue", { project: "ENG", title: "No" }),
      call("update_issue", { issue: "ENG-1", title: "No" }),
      call("add_comment", { body: "No", issue: "ENG-1" }),
      call("put_wiki_page", {
        baseRevision: 0,
        body: "No",
        path: "no",
        workspace: "acme",
      }),
    ]);

    expect(attempts).toEqual([
      "Tool 'create_issue' not found (code -32602)",
      "Tool 'update_issue' not found (code -32602)",
      "Tool 'add_comment' not found (code -32602)",
      "Tool 'put_wiki_page' not found (code -32602)",
    ]);
    expect(await call("get_issue", { issue: "ENG-1" })).toMatchObject({
      comments: [],
      title: "Shared",
      version: 1,
    });
    expect(await call("list_issues", { project: "ENG" })).toMatchObject({
      total: 1,
    });
    expect(await call("list_wiki_pages", { workspace: "acme" })).toEqual({
      pages: [],
    });
  });
});

const ErrorSchema = looseStruct({
  error: looseStruct({ message: Schema.String }),
});

const post = async (headers: Record<string, string>) => {
  const response = await fetchApi(
    appRequest(mcpUrl, {
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/list" }),
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...headers,
      },
      method: "POST",
    })
  );

  return {
    challenge: response.headers.get("www-authenticate"),
    message: parse(ErrorSchema, await response.json()).error.message,
    status: response.status,
  };
};

test("only a token opens the endpoint, and no web page does", async () => {
  const { alice, full } = await setup();
  const cookie = await sessionCookieFor(alice.userId);
  const challenge = "Bearer";

  expect(await post({ cookie, "sec-fetch-site": "same-origin" })).toEqual({
    challenge,
    message: "API token required",
    status: 401,
  });
  expect(await post({ authorization: "Bearer flint_nope" })).toEqual({
    challenge,
    message: "Invalid API token",
    status: 401,
  });
  expect(
    await post({ authorization: `Bearer ${full}`, origin: "http://evil.test" })
  ).toMatchObject({ status: 403 });

  const opened = await fetchApi(
    appRequest("/api/mcp", { headers: { authorization: `Bearer ${full}` } })
  );

  expect(opened.status).toBe(405);
  expect(opened.headers.get("allow")).toBe("POST");
});

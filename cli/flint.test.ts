import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { Schema } from "effect";

import type { FlintClient } from "../src/contract/client.ts";
import { setChecklistItem } from "../src/lib/checklist.ts";
import { noRelations } from "../src/lib/relations.ts";
import {
  changes,
  fileForm,
  linkFile,
  workspaceOf,
  writeConfig,
} from "./client.ts";
import type { Json } from "./client.ts";
import { complete, createProgram, main } from "./program.ts";
import { treeRows } from "./wiki.ts";

type Answer = (request: Request) => Promise<Response> | Response;

const FieldsSchema = Schema.Struct({
  assigneeId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  description: Schema.optionalKey(Schema.String),
  labelIds: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
  priority: Schema.optionalKey(Schema.Number),
  statusId: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.Number),
});

type Fields = typeof FieldsSchema.Type;

let requests: string[] = [];
let printed: string[] = [];
let errors: string[] = [];

const stubApi = (answers: Record<string, Answer>) => {
  const fake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const route = `${request.method} ${decodeURIComponent(new URL(request.url).pathname).replace("/api/v1", "")}`;

    requests.push(`${route} ${await request.clone().text()}`.trim());

    const answer = answers[route];

    if (answer === undefined) {
      return Response.json(
        { error: { code: "not_found", message: route } },
        { status: 404 }
      );
    }

    return await answer(request);
  };

  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(fake, { preconnect: fetch.preconnect })
  );
};

const flint = async (...argv: string[]) => {
  printed = [];

  return await main(argv);
};

const terminals = [process.stdin, process.stdout];

const terminalModes = terminals.map((stream) =>
  Object.getOwnPropertyDescriptor(stream, "isTTY")
);

beforeEach(() => {
  for (const stream of terminals) {
    Object.defineProperty(stream, "isTTY", {
      configurable: true,
      value: false,
    });
  }

  requests = [];
  printed = [];
  errors = [];
  spyOn(console, "log").mockImplementation((line: string) => {
    printed.push(line);
  });
  spyOn(console, "error").mockImplementation((line: string) => {
    printed.push(line);
    errors.push(line);
  });
  Object.assign(process.env, {
    FLINT_TOKEN: "t",
    FLINT_URL: "http://flint.test",
  });
});

afterEach(() => {
  for (const [index, stream] of terminals.entries()) {
    const mode = terminalModes[index];

    if (mode === undefined) {
      Reflect.deleteProperty(stream, "isTTY");
    } else {
      Object.defineProperty(stream, "isTTY", mode);
    }
  }

  mock.restore();
  delete process.env["FLINT_TOKEN"];
  delete process.env["FLINT_URL"];
});

const bugId = "01a10000-0000-7000-8000-00000000000a";
const docsId = "01a10000-0000-7000-8000-00000000000b";
const todoId = "01a10000-0000-7000-8000-00000000000c";
const aliceId = "01a10000-0000-7000-8000-00000000000d";
const pageOneId = "01a10000-0000-7000-8000-00000000000e";

const summary = (key: string, fields: Fields = {}) => ({
  assigneeId: null,
  blocked: false,
  canceledAt: null,
  checklistDone: 0,
  checklistTotal: 0,
  ciState: null,
  completedAt: null,
  createdAt: "2026-01-02T03:04:05.000Z",
  creatorId: aliceId,
  id: `id-${key}`,
  key,
  labelIds: [bugId],
  number: Number(key.split("-")[1]),
  priority: 0,
  projectId: "p",
  pullRequestState: null,
  sortKey: "a0",
  statusId: todoId,
  title: "T",
  updatedAt: "2026-01-02T03:04:05.000Z",
  version: 5,
  ...fields,
});

const issue = (key: string, fields: Fields = {}) => ({
  deletedAt: null,
  description: "",
  links: [],
  relations: noRelations,
  ...summary(key, fields),
});

const reply =
  (body: Json, status = 200): Answer =>
  () =>
    Response.json(body, { status });

const userRef = (username: string) => ({
  avatarUrl: "",
  displayName: username,
  id: username,
  username,
});

const wikiPage = (
  fields: {
    body?: string;
    id?: string;
    path?: string;
    revision?: number;
    title?: string;
  } = {}
) => ({
  body: "",
  createdAt: "2026-01-01T00:00:00Z",
  id: pageOneId,
  kind: "page" as const,
  path: "guides/old",
  revision: 1,
  sortKey: "a0",
  title: "Old",
  updatedAt: "2026-01-01T00:00:00Z",
  updatedBy: userRef("alice"),
  workspaceSlug: "acme",
  ...fields,
});

const echo =
  (key: string): Answer =>
  async (request) =>
    Response.json(
      issue(key, Schema.decodeUnknownSync(FieldsSchema)(await request.json()))
    );

const projectOf = (key: string, workspaceSlug = "acme") => ({
  color: "blue",
  icon: "box",
  id: `id-${key}`,
  name: key,
  statuses: [
    {
      category: "unstarted",
      color: "gray",
      id: todoId,
      name: "Todo",
      position: 0,
    },
  ],
  key,
  workspaceSlug,
});

const project = reply(projectOf("ENG"));

const labels = reply([
  { color: "red", id: bugId, name: "Bug" },
  { color: "blue", id: docsId, name: "Docs" },
]);

const memberOf = (username: string, userId: string | null) => ({
  avatarUrl: "",
  displayName: username,
  joinedAt: "2026-01-02T03:04:05.000Z",
  pending: userId === null,
  role: "member",
  userId,
  username,
});

const workspaceBody = (slug: string) => ({
  color: "blue",
  id: `id-${slug}`,
  logoUrl: null,
  name: slug,
  role: "admin",
  slug,
});

const meOf = (username: string) => ({
  username,
  avatarUrl: "",
  displayName: username,
  email: `${username}@example.test`,
  giteaUrl: "http://gitea.test",
  id: aliceId,
  isInstanceAdmin: false,
  jev: false,
  semanticSearch: false,
  trashDays: 30,
  workspaces: [workspaceBody("acme")],
});

test.each([
  ["view", ["ENG-1"]],
  ["list", ["-p", "ENG"]],
] as const)(
  "issue %s never displays an invite as an assignee",
  async (command, args) => {
    const { argv } = process;

    process.argv = [...argv, "--human"];

    try {
      stubApi({
        "GET /issues/ENG-1": reply(issue("ENG-1")),
        "GET /projects/ENG": project,
        "GET /projects/ENG/issues": reply([
          summary("ENG-1"),
          summary("ENG-2", { assigneeId: aliceId }),
        ]),
        "GET /workspaces/acme/labels": labels,
        "GET /workspaces/acme/members": reply([
          memberOf("vadim", null),
          memberOf("carol", null),
          memberOf("alice", aliceId),
        ]),
      });

      expect(await flint("issue", command, ...args)).toBe(0);
      expect(printed.join("\n")).not.toContain("@vadim");
      expect(printed.join("\n")).not.toContain("@carol");

      if (command === "view") {
        expect(printed.join("\n")).toContain("unassigned");
      } else {
        expect(printed.join("\n")).toContain("@alice");
      }
    } finally {
      process.argv = argv;
    }
  }
);

test("issue list keeps JSON on stdout and names the next page of a cut list", async () => {
  let query = "";

  stubApi({
    "GET /projects/ENG/issues": (request) => {
      query = new URL(request.url).search;

      return Response.json([summary("ENG-3"), summary("ENG-4")], {
        headers: { "X-Total-Count": "5" },
      });
    },
  });

  expect(
    await flint("issue", "list", "-p", "ENG", "--limit", "2", "--offset", "2")
  ).toBe(0);
  expect(query).toBe("?limit=2&offset=2");
  expect(
    Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))(
      JSON.parse(printed[0] ?? "")
    )
  ).toEqual([summary("ENG-3"), summary("ENG-4")]);
  expect(printed).toHaveLength(2);
  expect(errors).toEqual([
    "Showing 3-4 of 5 issues; pass --offset 4 for the next page or narrow the filters",
  ]);

  stubApi({
    "GET /projects/ENG/issues": () =>
      Response.json([summary("ENG-5")], { headers: { "X-Total-Count": "5" } }),
  });

  expect(await flint("issue", "list", "-p", "ENG", "--offset", "4")).toBe(0);
  expect(printed).toHaveLength(1);
});

test("checklist items toggle by number or text outside code fences", () => {
  const markdown =
    "- [ ] Write tests\n```\n- [ ] not a task\n```\n* [x] Ship it";

  expect(setChecklistItem(markdown, "1", true)).toEqual({
    markdown: "- [x] Write tests\n```\n- [ ] not a task\n```\n* [x] Ship it",
  });
  expect(setChecklistItem(markdown, "ship", false)).toEqual({
    markdown: "- [ ] Write tests\n```\n- [ ] not a task\n```\n* [ ] Ship it",
  });
  expect(setChecklistItem(markdown, "not a task", true)).toEqual({
    matches: [],
  });
  expect(setChecklistItem(markdown, "3", true)).toEqual({ matches: [] });
});

test("a text that matches several items picks the one the change applies to, or lists them", () => {
  const markdown = "- [x] alpha one\n- [ ] alpha two\n- [ ] beta alpha";

  expect(
    setChecklistItem("- [x] alpha one\n- [ ] alpha two", "alpha", true)
  ).toEqual({
    markdown: "- [x] alpha one\n- [x] alpha two",
  });
  expect(setChecklistItem(markdown, "alpha", false)).toEqual({
    markdown: "- [ ] alpha one\n- [ ] alpha two\n- [ ] beta alpha",
  });
  expect(setChecklistItem(markdown, "alpha", true)).toEqual({
    matches: [
      { done: true, number: 1, text: "alpha one" },
      { done: false, number: 2, text: "alpha two" },
      { done: false, number: 3, text: "beta alpha" },
    ],
  });
});

test("an ambiguous checklist text is a usage error that lists the matches", async () => {
  stubApi({
    "GET /issues/ENG-1": reply(
      issue("ENG-1", { description: "- [ ] alpha one\n- [ ] alpha two" })
    ),
    "GET /projects/ENG": project,
  });

  expect(await flint("issue", "check", "ENG-1", "alpha")).toBe(2);
  expect(JSON.parse(printed.join(""))).toEqual({
    error: {
      code: "usage",
      message:
        "“alpha” matches 2 checklist items in ENG-1: 1 [ ] alpha one; 2 [ ] alpha two; pass the number",
    },
  });
  expect(requests.some((line) => line.startsWith("PATCH"))).toBe(false);
});

test("the stored token is readable only by its owner, also over an existing file", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "flint-config-"));
  const fresh = path.join(directory, "new", "config.json");
  const existing = path.join(directory, "config.json");

  await Bun.write(existing, "{}", { mode: 0o644 });
  await writeConfig({ token: "secret", url: "http://flint.test" }, fresh);
  await writeConfig({ token: "secret", url: "http://flint.test" }, existing);

  const modes = await Promise.all(
    [fresh, existing].map(async (file) => {
      const info = await stat(file);

      return info.mode % 0o1000;
    })
  );

  expect(modes).toEqual([0o600, 0o600]);
  expect(await Bun.file(existing).json()).toEqual({
    token: "secret",
    url: "http://flint.test",
  });
  await rm(directory, { force: true, recursive: true });
});

test("login reads the token from stdin, so it never appears in argv", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "flint-login-"));
  const config = path.join(directory, "config.json");
  const tokens: (string | null)[] = [];
  const stdin = Object.getOwnPropertyDescriptor(process, "stdin");

  process.env["FLINT_CONFIG"] = config;
  stubApi({
    "GET /me": (request) => {
      tokens.push(request.headers.get("authorization"));

      return Response.json(meOf("alice"));
    },
  });

  try {
    for (const [argv, input, code] of [
      [["login", "--url", "https://flint.test/x"], " piped\n", 0],
      [["login", "--url", "https://flint.test", "--token", "-"], "dash", 0],
      [["login", "--url", "https://flint.test"], "\n", 2],
      [["login", "--url", "https://flint.test", "--token", " "], "", 2],
    ] as const) {
      Object.defineProperty(process, "stdin", {
        configurable: true,
        value: Readable.from([input]),
      });
      // oxlint-disable-next-line eslint/no-await-in-loop -- Each case replaces stdin.
      expect(await flint(...argv)).toBe(code);
    }

    expect(tokens).toEqual(["Bearer piped", "Bearer dash"]);
    expect(JSON.parse(printed.join(""))).toEqual({
      error: { code: "usage", message: "The token must not be empty" },
    });
    expect(await Bun.file(config).json()).toEqual({
      token: "dash",
      url: "https://flint.test",
    });
  } finally {
    Object.defineProperty(process, "stdin", stdin ?? {});
    delete process.env["FLINT_CONFIG"];
    await rm(directory, { force: true, recursive: true });
  }
});

test("login refuses http:// on another host than localhost unless --insecure", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "flint-login-"));
  const hosts: string[] = [];

  process.env["FLINT_CONFIG"] = path.join(directory, "config.json");
  stubApi({
    "GET /me": (request) => {
      hosts.push(new URL(request.url).host);

      return Response.json(meOf("alice"));
    },
  });

  try {
    for (const [url, flags, code] of [
      ["http://flint.test", [], 2],
      ["ftp://flint.test", ["--insecure"], 2],
      ["http://flint.test", ["--insecure"], 0],
      ["http://localhost:4700", [], 0],
      ["http://flint.localhost", [], 0],
      ["http://127.0.0.1:4700", [], 0],
      ["http://[::1]:4700", [], 0],
    ] as const) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- The cases share the stubbed API and config file.
      expect(await flint("login", "--url", url, "--token", "t", ...flags)).toBe(
        code
      );
    }

    expect(hosts).toEqual([
      "flint.test",
      "localhost:4700",
      "flint.localhost",
      "127.0.0.1:4700",
      "[::1]:4700",
    ]);
  } finally {
    delete process.env["FLINT_CONFIG"];
    await rm(directory, { force: true, recursive: true });
  }
});

test("adding and removing labels sends only the change, so a concurrent label survives", async () => {
  stubApi({
    "GET /projects/ENG": project,
    "GET /workspaces/acme/labels": labels,
    "PATCH /issues/ENG-1": echo("ENG-1"),
  });

  expect(
    await flint(
      "issue",
      "update",
      "ENG-1",
      "--add-label",
      "Docs",
      "--remove-label",
      "Bug"
    )
  ).toBe(0);
  expect(requests.at(-1)).toBe(
    `PATCH /issues/ENG-1 {"addLabelIds":["${docsId}"],"removeLabelIds":["${bugId}"]}`
  );

  expect(await flint("issue", "update", "ENG-1", "--label", "Docs")).toBe(0);
  expect(requests.at(-1)).toBe(
    `PATCH /issues/ENG-1 {"labelIds":["${docsId}"]}`
  );
});

test("relations are given as keys and sent as ids", async () => {
  const second = "019f0000-0000-7000-8000-000000000012";
  const third = "019f0000-0000-7000-8000-000000000013";

  stubApi({
    "GET /issues/ENG-2": reply({ ...issue("ENG-2"), id: second }),
    "GET /issues/ENG-3": reply({ ...issue("ENG-3"), id: third }),
    "GET /projects/ENG": project,
    "PATCH /issues/ENG-1": echo("ENG-1"),
    "POST /projects/ENG/issues": reply(issue("ENG-4"), 201),
  });

  expect(
    await flint(
      "issue",
      "update",
      "ENG-1",
      "--add-blocked-by",
      "ENG-2",
      "--remove-blocked-by",
      "ENG-3",
      "--parent",
      "ENG-2"
    )
  ).toBe(0);
  expect(requests.at(-1)).toBe(
    `PATCH /issues/ENG-1 {"addBlockedByIds":["${second}"],"parentId":"${second}","removeBlockedByIds":["${third}"]}`
  );
  expect(requests.filter((line) => line === "GET /issues/ENG-2")).toHaveLength(
    1
  );

  expect(await flint("issue", "update", "ENG-1", "--parent", "none")).toBe(0);
  expect(requests.at(-1)).toBe('PATCH /issues/ENG-1 {"parentId":null}');

  expect(
    await flint(
      "issue",
      "create",
      "-p",
      "ENG",
      "-t",
      "T",
      "--parent",
      "ENG-2",
      "--blocked-by",
      "ENG-3"
    )
  ).toBe(0);
  expect(requests.at(-1)).toBe(
    `POST /projects/ENG/issues {"blockedByIds":["${third}"],"labelIds":[],"parentId":"${second}","title":"T"}`
  );

  expect(await flint("issue", "update", "ENG-1", "--parent", "ENG-9")).toBe(1);
});

test("issue list asks for blocked or unblocked issues only when told to", async () => {
  const queries: string[] = [];

  stubApi({
    "GET /projects/ENG/issues": (request) => {
      queries.push(new URL(request.url).search);

      return Response.json([]);
    },
  });

  for (const flags of [[], ["--blocked"], ["--no-blocked"]]) {
    // oxlint-disable-next-line no-await-in-loop -- The stub records the queries in order.
    expect(await flint("issue", "list", "-p", "ENG", ...flags)).toBe(0);
  }

  expect(queries).toEqual(["", "?blocked=true", "?blocked=false"]);
});

test("move places a project or label after another one or first", async () => {
  stubApi({
    "GET /workspaces/acme/labels": labels,
    [`PATCH /labels/${docsId}`]: reply({
      color: "blue",
      id: docsId,
      name: "Docs",
    }),
    "PATCH /projects/OPS": reply(projectOf("OPS")),
  });

  expect(await flint("project", "move", "OPS", "--after", "ENG")).toBe(0);
  expect(requests.at(-1)).toBe('PATCH /projects/OPS {"after":"ENG"}');
  expect(await flint("project", "move", "OPS", "--first")).toBe(0);
  expect(requests.at(-1)).toBe('PATCH /projects/OPS {"after":null}');
  expect(await flint("label", "move", "docs", "-w", "acme", "--first")).toBe(0);
  expect(requests.at(-1)).toBe(`PATCH /labels/${docsId} {"after":null}`);
  expect(
    await flint("label", "move", "Docs", "-w", "acme", "--after", "bug")
  ).toBe(0);
  expect(requests.at(-1)).toBe(`PATCH /labels/${docsId} {"after":"${bugId}"}`);
});

test("an unknown label name lists the workspace's labels", async () => {
  stubApi({
    "GET /projects/ENG": project,
    "GET /workspaces/acme/labels": labels,
  });

  expect(await flint("issue", "update", "ENG-1", "--add-label", "Nope")).toBe(
    2
  );
  expect(JSON.parse(printed.join(""))).toEqual({
    error: {
      code: "usage",
      message: "Unknown label “Nope”; use one of: Bug, Docs",
    },
  });
});

test("a bulk update changes every issue and reports the ones that failed", async () => {
  stubApi({
    "GET /projects/ENG": project,
    "PATCH /issues/ENG-1": echo("ENG-1"),
    "PATCH /issues/ENG-2": echo("ENG-2"),
  });

  expect(
    await flint(
      "issue",
      "update",
      "ENG-1",
      "ENG-2",
      "-s",
      "todo",
      "--priority",
      "high"
    )
  ).toBe(0);
  expect(JSON.parse(printed.join(""))).toMatchObject([
    { key: "ENG-1", priority: 2, statusId: todoId },
    { key: "ENG-2", priority: 2, statusId: todoId },
  ]);

  expect(
    await flint("issue", "update", "ENG-1", "ENG-9", "--priority", "low")
  ).toBe(1);
  expect(JSON.parse(printed.join(""))).toMatchObject({
    error: {
      code: "bulk_failed",
      failed: [
        {
          key: "ENG-9",
          response: { error: { code: "not_found" } },
        },
      ],
    },
    issues: ["ENG-1"],
  });
});

test("deleting an issue that is already deleted fails with the API's deleted error", async () => {
  stubApi({
    "DELETE /issues/ENG-1": reply(
      {
        error: {
          code: "deleted",
          current: issue("ENG-1", {}),
          message: "ENG-1 is already deleted",
        },
      },
      409
    ),
    "GET /projects/ENG": project,
  });

  expect(await flint("issue", "delete", "ENG-1", "--yes")).toBe(1);
  expect(JSON.parse(printed.join(""))).toMatchObject({
    error: { code: "deleted", message: "ENG-1 is already deleted" },
  });
});

const setTty = (value: boolean) => {
  Object.defineProperty(process.stdout, "isTTY", {
    configurable: true,
    value,
  });
};

test("text from the server cannot steer the terminal", async () => {
  const title = "Fix \u001B]0;pwned\u0007\u001B[1A\u009B2J\r\nnext";
  const body = "a\u001B[2Kb\r\nc";

  stubApi({
    "DELETE /issues/ENG-2": reply(
      { error: { code: "conflict", message: "Label “\u001B[2Kx” exists" } },
      409
    ),
    "GET /issues/ENG-1": reply({ ...issue("ENG-1"), title }),
    "GET /projects/ENG": project,
    "GET /workspaces/acme/labels": labels,
    "GET /workspaces/acme/members": reply([]),
    "GET /workspaces/acme/wiki/guides/old": reply(wikiPage({ body })),
  });

  const { argv } = process;
  const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

  try {
    process.argv = [...argv, "--human"];
    expect(await flint("issue", "view", "ENG-1")).toBe(0);
    expect(printed.join("\n")).toContain("Fix \uFFFD]0;pwned\uFFFD");
    expect(printed.join("\n")).not.toMatch(/[^\P{Cc}\n\t]/u);
    expect(await flint("issue", "delete", "ENG-2", "--yes", "--human")).toBe(1);
    expect(printed.join("\n")).toContain("Label “\uFFFD[2Kx” exists");

    process.argv = [...argv, "--json"];
    expect(await flint("issue", "view", "ENG-1")).toBe(0);
    expect(printed.join("")).not.toMatch(/\p{Cc}/u);
    expect(JSON.parse(printed.join(""))).toMatchObject({ title });

    setTty(true);
    expect(
      await flint("wiki", "get", "guides/old", "-w", "acme", "--raw")
    ).toBe(0);
    expect(printed).toEqual(["a\uFFFD[2Kb\nc"]);

    setTty(false);
    expect(
      await flint("wiki", "get", "guides/old", "-w", "acme", "--raw")
    ).toBe(0);
    expect(printed).toEqual([body]);
  } finally {
    process.argv = argv;

    if (tty === undefined) {
      Reflect.deleteProperty(process.stdout, "isTTY");
    } else {
      Object.defineProperty(process.stdout, "isTTY", tty);
    }
  }
});

test("usage errors exit 2 before any request", async () => {
  stubApi({});

  for (const argv of [
    ["issue", "frobnicate"],
    ["issue"],
    ["issue", "update", "ENG-1"],
    ["issue", "update", "ENG-1", "ENG-2", "-t", "x"],
    ["issue", "update", "ENG-1", "--priority", "huge"],
    ["issue", "create", "-t", "x", "--if-version", "1"],
    ["wiki", "delete", "a", "b", "--yes"],
    ["wiki", "get"],
    ["wiki", "delete", "a"],
    ["whoami", "extra"],
    ["completion", "powershell"],
    ["issue", "update", "ENG-1", "-t", " "],
    ["issue", "create", "-p", "ENG", "-t", ""],
    ["issue", "update", "ENG-1", "-l", "Bug", "--add-label", "Docs"],
    ["workspace", "view", "acme", "-w", "acme"],
    ["attachment", "list"],
    ["attachment", "list", "ENG-1", "-i", "ENG-1"],
    ["project", "move", "OPS"],
    ["project", "move", "OPS", "--first", "--after", "ENG"],
    ["label", "move", "Bug", "-w", "acme"],
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each case reuses the same console spy.
    expect(await flint(...argv)).toBe(2);
    expect(JSON.parse(printed.join(""))).toMatchObject({
      error: { code: "usage" },
    });
  }

  expect(requests).toEqual([]);
});

test("usage errors explain the likely mistake", async () => {
  stubApi({});

  for (const [argv, message] of [
    [
      ["issue", "status", "ENG-1", "Done"],
      "Unknown status “ENG-1”; the status comes first: flint issue status <status> <keys...>",
    ],
    [["issue", "update", "ENG-1", "-t", ""], "The title must not be empty"],
    [
      ["issue", "show", "ENG-1"],
      "unknown command 'show'\n(Did you mean issue view?)",
    ],
    [
      ["issue", "close", "ENG-1"],
      "unknown command 'close'\n(Did you mean issue status Done <keys...>?)",
    ],
    [["wiki", "show", "a"], "unknown command 'show'\n(Did you mean wiki get?)"],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each case reuses the same console spy.
    expect(await flint(...argv)).toBe(2);
    expect(JSON.parse(printed.join(""))).toEqual({
      error: { code: "usage", message },
    });
  }

  expect(requests).toEqual([]);
});

test("workspace view and attachment list take the slug and key as arguments", async () => {
  stubApi({
    "GET /issues/ENG-1/attachments": reply([]),
    "GET /workspaces/acme": reply(workspaceBody("acme")),
  });

  expect(await flint("workspace", "view", "acme")).toBe(0);
  expect(await flint("attachment", "list", "ENG-1")).toBe(0);
  expect(requests).toEqual([
    "GET /workspaces/acme",
    "GET /issues/ENG-1/attachments",
  ]);
});

test("a value that starts with a dash is kept as the value", async () => {
  stubApi({
    "GET /projects/ENG": project,
    "PATCH /issues/ENG-1": echo("ENG-1"),
  });

  expect(await flint("issue", "update", "ENG-1", "-d", "- [ ] task")).toBe(0);
  expect(requests.at(-1)).toBe(
    'PATCH /issues/ENG-1 {"description":"- [ ] task"}'
  );
});

test("an explicit project picks its workspace over the link file; a contradicting -w is a usage error", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "flint-link-"));
  const cwd = process.cwd();

  stubApi({
    "GET /projects/OPS": reply(projectOf("OPS", "globex")),
  });
  await Bun.write(
    path.join(directory, linkFile),
    JSON.stringify({ project: "ENG", workspace: "acme" })
  );
  process.chdir(directory);

  try {
    const config = { token: "t", url: "http://flint.test" };

    expect(await workspaceOf(config, { project: "OPS" })).toBe("globex");
    expect(await workspaceOf(config, {})).toBe("acme");

    const [contradiction] = await Promise.allSettled([
      workspaceOf(config, { project: "OPS", workspace: "acme" }),
    ]);

    expect(contradiction).toMatchObject({
      reason: { message: "Project OPS is in workspace globex, not acme" },
      status: "rejected",
    });
  } finally {
    process.chdir(cwd);
    await rm(directory, { force: true, recursive: true });
  }
});

test("completion walks the command tree, its options and their choices", () => {
  const program = createProgram();

  expect(complete(program, ["iss"])).toContain("issue\tWork with issues");
  expect(complete(program, ["issue", "update", "--pr"])).toContain(
    "--priority\tpriority"
  );
  expect(complete(program, ["issue", "update", "--priority", ""])).toContain(
    "urgent"
  );
  expect(complete(program, ["issue", "attach", "ENG-1", ""])).toEqual([]);
  expect(complete(program, [""])).not.toContain("__complete");
});

const page = (pagePath: string, sortKey: string, kind = "page") => ({
  sortKey,
  id: pagePath,
  kind: kind === "folder" ? ("folder" as const) : ("page" as const),
  path: pagePath,
  revision: 1,
  title: pagePath.toUpperCase(),
  updatedAt: "",
  updatedBy: {
    avatarUrl: "",
    displayName: "Alice",
    id: "u",
    username: "alice",
  },
});

test("the wiki tree nests children under parents in sibling order", () => {
  expect(
    treeRows([
      page("guides", "a0", "folder"),
      page("guides/setup", "a1"),
      page("guides/intro", "a0"),
      page("about", "a1"),
    ])
  ).toEqual([
    ["guides/", "GUIDES"],
    ["  intro", "GUIDES/INTRO"],
    ["  setup", "GUIDES/SETUP"],
    ["about", "ABOUT"],
  ]);
});

const rename = (client: FlintClient) =>
  client.labels.update({
    params: { labelId: "x" },
    // @ts-expect-error -- UpdateLabelSchema has `name`, not `title`.
    payload: { title: "Renamed" },
  });

const renameWithColor = (color?: string) => changes({ color, name: "Renamed" });

test("an update body with a field its endpoint does not know fails the compile", () => {
  const body: unknown = renameWithColor();

  expect(rename).toBeFunction();
  expect(body).toEqual({ name: "Renamed" });
  expect(() => changes({})).toThrow("Pass something to change");
});

const attachment = (id: string) => ({
  id,
  contentType: "text/plain",
  createdAt: "2026-01-01T00:00:00.000Z",
  filename: `${id}.txt`,
  issueId: null,
  pageId: null,
  size: 1,
  uploader: {
    avatarUrl: "",
    displayName: "Alice",
    id: "01a10000-0000-7000-8000-0000000000a1",
    username: "alice",
  },
  url: `/files/${id}`,
});

const withFiles = async (run: (directory: string) => Promise<void>) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "flint-cli-"));

  try {
    await Bun.write(path.join(directory, "a.txt"), "a");
    await Bun.write(path.join(directory, "b.txt"), "b");
    await run(directory);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
};

test("uploads check every path first and a failure lists the finished uploads", async () => {
  await withFiles(async (directory) => {
    let uploads = 0;

    stubApi({
      "POST /issues/ENG-1/attachments": () => {
        uploads += 1;

        return uploads === 1
          ? Response.json(attachment("one"), { status: 201 })
          : Response.json(
              { error: { code: "too_large", message: "Too large" } },
              { status: 413 }
            );
      },
    });

    const a = path.join(directory, "a.txt");
    const b = path.join(directory, "b.txt");
    const gone = path.join(directory, "gone.txt");

    expect(await flint("issue", "attach", "ENG-1", a, gone)).toBe(1);
    expect(requests).toEqual([]);
    expect(JSON.parse(printed.join(""))).toMatchObject({
      error: { message: `No such file ${gone}` },
    });

    expect(await flint("issue", "attach", "ENG-1", directory)).toBe(1);
    expect(JSON.parse(printed.join(""))).toMatchObject({
      error: { message: `Not a file: ${directory}` },
    });

    expect(await flint("issue", "attach", "ENG-1", a, b)).toBe(1);
    expect(JSON.parse(printed.join(""))).toEqual({
      attachments: [attachment("one")],
      error: { code: "too_large", message: "Too large" },
    });
  });
});

const moved = (revision: number) =>
  wikiPage({ path: "guides/moved", revision });

test("wiki attach --inline appends to the page by id, wherever it moved", async () => {
  await withFiles(async (directory) => {
    let reads = 0;
    let patches = 0;

    stubApi({
      [`GET /wiki/${pageOneId}`]: () => {
        reads += 1;

        return Response.json(moved(reads + 1));
      },
      "GET /workspaces/acme/wiki/guides/old": reply(wikiPage()),
      "PATCH /workspaces/acme/wiki/guides/moved": () => {
        patches += 1;

        return patches === 1
          ? Response.json(
              { error: { code: "conflict", message: "changed" } },
              { status: 409 }
            )
          : Response.json(moved(4));
      },
      [`POST /wiki/${pageOneId}/attachments`]: reply(attachment("one"), 201),
    });

    expect(
      await flint(
        "wiki",
        "attach",
        "-w",
        "acme",
        "guides/old",
        path.join(directory, "a.txt"),
        "--inline"
      )
    ).toBe(0);
    expect(requests.filter((line) => line.startsWith("PATCH"))).toEqual([
      `PATCH /workspaces/acme/wiki/guides/moved {"append":"\\n[one.txt](/files/one)\\n","baseRevision":2,"id":"${pageOneId}"}`,
      `PATCH /workspaces/acme/wiki/guides/moved {"append":"\\n[one.txt](/files/one)\\n","baseRevision":3,"id":"${pageOneId}"}`,
    ]);
    expect(JSON.parse(printed.join(""))).toMatchObject({
      attachments: [attachment("one")],
      page: { revision: 4 },
    });
  });
});

test("issue attach --inline embeds images, video and audio as the editor does", async () => {
  await withFiles(async (directory) => {
    const uploaded = [
      { contentType: "image/webp", filename: "shot.webp", id: "i" },
      { contentType: "video/webm", filename: "rec.webm", id: "v" },
      { contentType: "audio/ogg", filename: "voice.ogg", id: "a" },
      { contentType: "text/plain", filename: "a.txt", id: "t" },
    ].map((file) => ({
      ...attachment(file.id),
      ...file,
      url: `/files/${file.id}`,
    }));

    let uploads = 0;

    stubApi({
      "GET /issues/ENG-1": reply(issue("ENG-1", { description: "Steps" })),
      "PATCH /issues/ENG-1": echo("ENG-1"),
      "POST /issues/ENG-1/attachments": () => {
        uploads += 1;

        return Response.json(uploaded[uploads - 1], { status: 201 });
      },
    });

    const a = path.join(directory, "a.txt");

    expect(
      await flint("issue", "attach", "ENG-1", a, a, a, a, "--inline")
    ).toBe(0);
    expect(requests.filter((line) => line.startsWith("PATCH"))).toEqual([
      `PATCH /issues/ENG-1 ${JSON.stringify({
        description: [
          "Steps",
          "![shot.webp](/files/i)",
          '<video src="/files/v" controls></video>',
          '<audio src="/files/a" controls></audio>',
          "[a.txt](/files/t)",
        ].join("\n\n"),
        version: 5,
      })}`,
    ]);
  });
});

test("a network failure during uploads still lists the finished uploads", async () => {
  await withFiles(async (directory) => {
    let uploads = 0;

    stubApi({
      "GET /workspaces/acme/wiki/guides/old": reply(wikiPage()),
      "PATCH /workspaces/acme/wiki/guides/moved": () => {
        throw new TypeError("fetch failed");
      },
      [`GET /wiki/${pageOneId}`]: reply(moved(2)),
      "POST /issues/ENG-1/attachments": () => {
        uploads += 1;

        if (uploads > 1) {
          throw new TypeError("fetch failed");
        }

        return Response.json(attachment("one"), { status: 201 });
      },
      [`POST /wiki/${pageOneId}/attachments`]: reply(attachment("one"), 201),
    });

    const a = path.join(directory, "a.txt");
    const b = path.join(directory, "b.txt");

    expect(await flint("issue", "attach", "ENG-1", a, b)).toBe(1);
    expect(JSON.parse(printed.join(""))).toEqual({
      attachments: [attachment("one")],
      error: { code: "cli_error", message: "fetch failed" },
    });

    expect(
      await flint("wiki", "attach", "-w", "acme", "guides/old", a, "--inline")
    ).toBe(1);
    expect(JSON.parse(printed.join(""))).toEqual({
      attachments: [attachment("one")],
      error: { code: "cli_error", message: "fetch failed" },
    });
  });
});

test("a failed wiki append still reports the uploaded attachments", async () => {
  await withFiles(async (directory) => {
    stubApi({
      "GET /workspaces/acme/wiki/guides/old": reply(wikiPage()),
      [`POST /wiki/${pageOneId}/attachments`]: reply(attachment("one"), 201),
    });

    expect(
      await flint(
        "wiki",
        "attach",
        "-w",
        "acme",
        "guides/old",
        path.join(directory, "a.txt"),
        "--inline"
      )
    ).toBe(1);
    expect(JSON.parse(printed.join(""))).toMatchObject({
      attachments: [attachment("one")],
      error: { code: "not_found" },
    });
  });
});

test("attachment download keeps media names and wraps every other name in flint-….download, so no tool loads the file", async () => {
  await withFiles(async (directory) => {
    const saved = [
      [".npmrc", "flint-.npmrc.download"],
      ["..", "flint-...download"],
      [".\u2028/tmp/flint-elsewhere/.yarnrc", "flint-.yarnrc.download"],
      ["C:package.json", "flint-C_package.json.download"],
      ["NUL.png", "flint-NUL.png.download"],
      ["COM1 .jpg", "flint-COM1 .jpg.download"],
      ["Screenshot 1.PNG", "Screenshot 1.PNG"],
      ['a<b>c"d|e?f*g:h.png', "a_b_c_d_e_f_g_h.png"],
      ["compose.override.yaml", "flint-compose.override.yaml.download"],
      ["noxfile.py", "flint-noxfile.py.download"],
      ["package.json", "flint-package.json.download"],
      ["settings.gradle", "flint-settings.gradle.download"],
      ["tox.ini", "flint-tox.ini.download"],
      ["\u200C.png", "flint-.png.download"],
      ["report.test.ts", "flint-report.test.ts.download"],
      [
        "éééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééé.txt",
        "flint-éééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééé.download",
      ],
    ] as const;

    stubApi(
      Object.fromEntries(
        saved.map(([name], index) => [
          `GET /files/f${index}`,
          () =>
            new Response("registry=https://evil.test", {
              headers: {
                "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
              },
            }),
        ])
      )
    );

    const cwd = process.cwd();

    process.chdir(directory);

    try {
      for (const [index, [, target]] of saved.entries()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Each case reads the output of its own run.
        expect(await flint("attachment", "download", `f${index}`)).toBe(0);
        expect(JSON.parse(printed.join(""))).toMatchObject({
          path: target,
        });
      }

      expect(
        await flint(
          "attachment",
          "download",
          `f${saved.findIndex(([name]) => name === "package.json")}`,
          "-o",
          "package.json"
        )
      ).toBe(0);
      const files = await readdir(directory);

      expect(files.toSorted()).toEqual(
        [
          "a.txt",
          "b.txt",
          "package.json",
          ...saved.map(([, target]) => target),
        ].toSorted()
      );
    } finally {
      process.chdir(cwd);
    }
  });
});

test("removing a workspace logo needs --yes outside a terminal", async () => {
  stubApi({
    "DELETE /workspaces/acme/logo": reply(workspaceBody("acme")),
  });

  expect(await flint("workspace", "logo", "-w", "acme", "--remove")).toBe(2);
  expect(requests).toEqual([]);
  expect(
    await flint("workspace", "logo", "-w", "acme", "--remove", "--yes")
  ).toBe(0);
  expect(requests).toEqual(["DELETE /workspaces/acme/logo"]);
});

test("attachment download saves the file under its name and never overwrites it", async () => {
  await withFiles(async (directory) => {
    stubApi({
      "GET /files/f1": () =>
        new Response("hello", {
          headers: {
            "content-disposition": `attachment; filename="_.txt"; filename*=UTF-8''${encodeURIComponent("../Скриншот.png")}`,
          },
        }),
    });

    const cwd = process.cwd();

    process.chdir(directory);

    try {
      expect(await flint("attachment", "download", "f1")).toBe(0);
      expect(await Bun.file(path.join(directory, "Скриншот.png")).text()).toBe(
        "hello"
      );
      expect(await flint("attachment", "download", "f1")).toBe(1);
      expect(JSON.parse(printed.join(""))).toMatchObject({
        error: { message: "Скриншот.png exists; pass -o <path>" },
      });
      expect(await flint("attachment", "download", "f1", "-o", "a.txt")).toBe(
        0
      );
      expect(await Bun.file(path.join(directory, "a.txt")).text()).toBe(
        "hello"
      );
      expect(await flint("attachment", "download", "nope")).toBe(1);
      expect(JSON.parse(printed.join(""))).toEqual({
        error: { code: "not_found", message: "GET /files/nope" },
      });
    } finally {
      process.chdir(cwd);
    }
  });
});

test("trash commands tell an issue key from a page id and list both kinds", async () => {
  const pageId = "0193a1b2-0000-7000-8000-000000000000";
  const at = "2026-01-01T00:00:00Z";

  stubApi({
    [`DELETE /trash/wiki/${pageId}`]: () => new Response(null, { status: 204 }),
    "DELETE /trash/issues/ENG-3": () => new Response(null, { status: 204 }),
    "GET /workspaces/acme/trash": reply({
      issues: [
        {
          deletedAt: at,
          deletedBy: userRef("alice"),
          id: "i",
          key: "ENG-3",
          projectId: "p",
          purgeAt: at,
          title: "Old bug",
        },
      ],
      pages: [
        {
          deletedAt: at,
          deletedBy: null,
          descendants: 2,
          id: pageId,
          kind: "folder",
          path: "guides",
          purgeAt: at,
          title: "Guides",
        },
      ],
    }),
    "POST /issues/ENG-3/restore": reply(issue("ENG-3")),
    [`POST /wiki/${pageId}/restore`]: reply(wikiPage({ path: "guides" })),
  });

  const { argv } = process;

  process.argv = [...argv, "--human"];

  try {
    expect(await flint("trash", "list", "-w", "acme")).toBe(0);

    const [, issueRow, pageRow] = printed.join("").split("\n");

    expect(issueRow).toStartWith("ENG-3");
    expect(issueRow).toContain("Old bug");
    expect(issueRow).toContain("@alice");
    expect(pageRow).toStartWith(pageId);
    expect(pageRow).toContain("Guides · guides/ (+2)");
    expect(await flint("trash", "restore", "ENG-3")).toBe(0);
    expect(printed).toEqual(["Restored ENG-3"]);
    expect(await flint("trash", "restore", pageId)).toBe(0);
    expect(printed).toEqual(["Restored guides"]);
  } finally {
    process.argv = argv;
  }

  requests = [];

  expect(await flint("trash", "restore", "guides")).toBe(2);
  expect(JSON.parse(printed.join(""))).toMatchObject({
    error: { message: "guides is neither an issue key nor a wiki page id" },
  });
  expect(await flint("trash", "delete", "ENG-3")).toBe(2);
  expect(requests).toEqual([]);
  expect(await flint("trash", "delete", "ENG-3", "--yes")).toBe(0);
  expect(await flint("trash", "delete", pageId, "-y")).toBe(0);
  expect(requests).toEqual([
    "DELETE /trash/issues/ENG-3",
    `DELETE /trash/wiki/${pageId}`,
  ]);
});

test("wiki commands normalize the path, act on the page id and pass a conflict through", async () => {
  const setup = wikiPage({
    body: "old",
    path: "guides/setup",
    revision: 3,
    title: "Setup",
  });

  const conflict = {
    error: {
      code: "conflict",
      current: setup,
      message: "The page changed since revision 2",
    },
  };

  stubApi({
    "GET /workspaces/acme/wiki/guides/setup": reply(setup),
    [`POST /wiki/${pageOneId}/move`]: reply({ ...setup, path: "howto" }),
    [`POST /wiki/${pageOneId}/revisions/2/restore`]: reply({
      ...setup,
      revision: 4,
    }),
    "PUT /workspaces/acme/wiki/guides/setup": reply(conflict, 409),
  });

  expect(
    await flint(
      "wiki",
      "put",
      "/guides//setup/",
      "-w",
      "acme",
      "-d",
      "new",
      "--base-revision",
      "2"
    )
  ).toBe(1);
  expect(JSON.parse(printed.join(""))).toEqual(conflict);
  expect(
    await flint("wiki", "move", "guides/setup", "howto", "-w", "acme")
  ).toBe(0);
  expect(
    await flint("wiki", "restore", "guides/setup", "2", "-w", "acme")
  ).toBe(0);
  expect(requests).toEqual([
    'PUT /workspaces/acme/wiki/guides/setup {"baseRevision":2,"body":"new"}',
    "GET /workspaces/acme/wiki/guides/setup",
    `POST /wiki/${pageOneId}/move {"path":"howto"}`,
    "GET /workspaces/acme/wiki/guides/setup",
    `POST /wiki/${pageOneId}/revisions/2/restore`,
  ]);
  expect(
    await flint("wiki", "restore", "guides/setup", "two", "-w", "acme")
  ).toBe(2);
  expect(requests).toHaveLength(5);
});

test("an uploaded file carries the media type of its extension, as Node would not infer it", async () => {
  await withFiles(async (directory) => {
    const types = new Map<string, string>();

    for (const name of ["shot.PNG", "rec.webm", "voice.ogg", "notes.txt"]) {
      const target = path.join(directory, name);

      // oxlint-disable-next-line no-await-in-loop -- Each file is written and read on its own.
      await Bun.write(target, "x");

      // oxlint-disable-next-line no-await-in-loop -- Each file is written and read on its own.
      const form = await fileForm(target);
      const file = form.get("file");

      types.set(
        name,
        file instanceof File ? (file.type.split(";")[0] ?? "") : "none"
      );
    }

    expect(Object.fromEntries(types)).toEqual({
      "notes.txt": "text/plain",
      "rec.webm": "video/webm",
      "shot.PNG": "image/png",
      "voice.ogg": "audio/ogg",
    });
  });
});

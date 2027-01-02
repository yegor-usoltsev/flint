import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { Option, Schema } from "effect";

import { shutdown } from "~/server/runtime";

import { config } from "../../test/config";
import { db } from "../../test/db";
import { createToken, revokeToken } from "../../test/promises";
import { looseStruct } from "../../test/schema";
import { parse } from "../gitea-client";

const url = process.env["FLINT_URL"] ?? config.appUrl;
const binary = process.env["FLINT_BIN"] ?? "";

const command =
  binary === ""
    ? ["bun", path.join(import.meta.dir, "../../cli/flint.ts")]
    : binary
        .split(" ")
        .map((part, index) => (index === 0 ? part : path.resolve(part)));

const home = await mkdtemp(path.join(os.tmpdir(), "flint-smoke-"));
const run = Date.now().toString(36);

const writePng = async (target: string, side: number) => {
  const source = Bun.file(
    path.join(import.meta.dir, "../../test/fixtures/noise.png")
  );

  await Bun.write(
    target,
    await new Bun.Image(source)
      .resize(side, side, { fit: "fill" })
      .png()
      .bytes()
  );
};

const ifVersion = "--if-version";
const priority = "--priority";

const [alice] = await db<{ id: string }[]>`
  select id from users where username = 'alice'
`;

if (alice === undefined) {
  throw new Error("Run bun run demo first");
}

const actor = { userId: alice.id };
const token = await createToken(actor, { name: "cli-smoke" });

const flint = (args: string[], stdin?: string) => {
  const result = Bun.spawnSync([...command, ...args], {
    cwd: home,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => !name.startsWith("FLINT_")
        )
      ),
      FLINT_CONFIG: path.join(home, "config.json"),
    },
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
  });

  const stdout = result.stdout.toString();

  const json = Option.getOrUndefined(
    Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(stdout)
  );

  return { code: result.exitCode, json, stdout };
};

const ok = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  args: string[],
  stdin?: string
) => {
  const result = flint(args, stdin);

  assert.equal(result.code, 0, `flint ${args.join(" ")}: ${result.stdout}`);

  return parse(schema, result.json);
};

const ErrorSchema = Schema.Struct({
  error: looseStruct({
    code: Schema.String,
    current: Schema.optional(
      looseStruct({
        revision: Schema.optional(Schema.Number),
        version: Schema.optional(Schema.Number),
      })
    ),
  }),
});

const failure = (args: string[], code = 1) => {
  const result = flint(args);

  assert.equal(result.code, code, `flint ${args.join(" ")}: ${result.stdout}`);

  return parse(looseStruct(ErrorSchema.fields), result.json).error;
};

const IssueSchema = looseStruct({
  assigneeId: Schema.NullOr(Schema.String),
  blocked: Schema.Boolean,
  checklistDone: Schema.Number,
  checklistTotal: Schema.Number,
  deletedAt: Schema.NullOr(Schema.String),
  description: Schema.String,
  id: Schema.String,
  key: Schema.String,
  labelIds: Schema.Array(Schema.String),
  links: Schema.Array(Schema.Unknown),
  priority: Schema.Number,
  projectId: Schema.String,
  statusId: Schema.String,
  title: Schema.String,
  version: Schema.Number,
});

const PageSchema = looseStruct({
  body: Schema.String,
  id: Schema.String,
  kind: Schema.String,
  path: Schema.String,
  revision: Schema.Number,
});

const AnySchema = Schema.Unknown;
const ListSchema = Schema.Array(looseStruct({ key: Schema.String }));
const IdSchema = looseStruct({ id: Schema.String });

const ProjectSchema = looseStruct({
  key: Schema.String,
  statuses: Schema.Array(
    looseStruct({ id: Schema.String, name: Schema.String })
  ),
});

const NamedSchema = Schema.Array(
  looseStruct({ id: Schema.String, name: Schema.String })
);

const EventSchema = Schema.Struct({
  entity: Schema.String,
  id: Schema.String,
  projectId: Schema.NullOr(Schema.String),
});

const readEvents = async (signal: AbortSignal) => {
  const response = await fetch(new URL("/api/v1/workspaces/acme/stream", url), {
    headers: { authorization: `Bearer ${token.token}` },
    signal,
  });

  assert.equal(response.status, 200);
  assert.ok(response.body);

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";

  const nextFrame = async (skipPings = false): Promise<string> => {
    const end = buffer.indexOf("\n\n");

    if (end === -1) {
      const { done, value } = await reader.read();

      assert.ok(!done);
      buffer += value;

      return await nextFrame(skipPings);
    }

    const frame = buffer.slice(0, end);

    buffer = buffer.slice(end + 2);

    return frame.startsWith("event: ping") && skipPings
      ? await nextFrame(true)
      : frame;
  };

  return nextFrame;
};

const lines = (args: string[]) => flint(args).stdout.split("\n");

const issueFlows = async () => {
  const { statuses } = ok(ProjectSchema, ["project", "view", "ENG"]);

  const statusId = (name: string) =>
    statuses.find((status) => status.name === name)?.id;

  const labels = ok(NamedSchema, ["label", "list"]);

  const labelId = (name: string) =>
    labels.find((label) => label.name === name)?.id;

  const abort = new AbortController();
  const nextFrame = await readEvents(abort.signal);

  assert.equal(await nextFrame(), "retry: 3000");
  assert.equal(await nextFrame(), "event: ping\ndata:");

  const issue = ok(IssueSchema, [
    "issue",
    "create",
    "-t",
    `CLI smoke ${run}`,
    "-s",
    "In Progress",
    priority,
    "high",
    "-a",
    "@me",
    "-l",
    "bug",
    "-d",
    "- [ ] one\n- [x] two",
  ]);

  assert.deepEqual(
    [
      issue.priority,
      issue.assigneeId,
      issue.statusId,
      issue.checklistDone,
      issue.checklistTotal,
    ],
    [2, alice.id, statusId("In Progress"), 1, 2]
  );

  const deadline = setTimeout(() => {
    abort.abort();
  }, 10_000);

  const event = await nextFrame(true);

  clearTimeout(deadline);

  assert.deepEqual(parse(EventSchema, JSON.parse(event.slice(6))), {
    entity: "issue",
    id: issue.id,
    projectId: issue.projectId,
  });
  abort.abort();

  const edited = ok(IssueSchema, [
    "issue",
    "edit",
    issue.key,
    priority,
    "urgent",
    "-s",
    "In Review",
    "-a",
    "none",
    "--add-label",
    "Docs",
    "--remove-label",
    "bug",
  ]);

  assert.deepEqual(
    [edited.priority, edited.statusId, edited.assigneeId, edited.labelIds],
    [1, statusId("In Review"), null, [labelId("Docs")]]
  );
  assert.equal(
    ok(IssueSchema, ["issue", "status", "todo", issue.key.toLowerCase()])
      .statusId,
    statusId("Todo")
  );

  const checked = ok(IssueSchema, ["issue", "check", issue.key, "one"]);

  assert.equal(checked.checklistDone, 2);
  assert.equal(
    ok(IssueSchema, ["issue", "check", issue.key, "2", "--uncheck"])
      .checklistDone,
    1
  );

  const rewritten = ok(
    IssueSchema,
    [
      "issue",
      "update",
      issue.key,
      "-F",
      "-",
      ifVersion,
      String(checked.version + 1),
    ],
    "Rewritten by an agent"
  );

  assert.equal(rewritten.description, "Rewritten by an agent");

  const conflict = failure([
    "issue",
    "update",
    issue.key,
    "-t",
    "Stale",
    ifVersion,
    "1",
  ]);

  assert.equal(conflict.code, "conflict");
  assert.equal(conflict.current?.version, rewritten.version);

  const second = ok(IssueSchema, ["issue", "create", "-t", `CLI bulk ${run}`]);

  const bulk = ok(Schema.Array(IssueSchema), [
    "issue",
    "update",
    issue.key,
    second.key,
    priority,
    "low",
    "--add-label",
    "Docs",
  ]);

  assert.deepEqual(
    bulk.map((item) => [item.key, item.priority, item.labelIds]),
    [
      [issue.key, 4, [labelId("Docs")]],
      [second.key, 4, [labelId("Docs")]],
    ]
  );

  const related = ok(IssueSchema, [
    "issue",
    "update",
    second.key,
    "--add-blocked-by",
    issue.key,
    "--parent",
    issue.key,
  ]);

  assert.equal(related.blocked, true);
  assert.equal(
    failure(["issue", "update", issue.key, "--add-blocked-by", second.key])
      .code,
    "invalid_request"
  );

  const startable = ok(ListSchema, [
    "issue",
    "list",
    "--no-blocked",
    "-q",
    run,
  ]);

  assert.deepEqual(
    startable.map((item) => item.key),
    [issue.key]
  );

  const partial = failure([
    "issue",
    "update",
    second.key,
    "ENG-999999",
    priority,
    "high",
  ]);

  assert.equal(partial.code, "bulk_failed");
  assert.equal(
    failure(["issue", "update", issue.key, second.key, "-t", "x"], 2).code,
    "usage"
  );

  const comment = ok(IdSchema, [
    "comment",
    "add",
    issue.key,
    "Root",
    "cause",
    "found",
  ]);

  ok(
    AnySchema,
    ["comment", "edit", comment.id, "-F", "-"],
    "Root cause: cache"
  );

  const view = ok(
    looseStruct({
      comments: Schema.Array(looseStruct({ body: Schema.String })),
    }),
    ["issue", "view", issue.key, "--comments"]
  );

  assert.deepEqual(
    view.comments.map(({ body }) => body),
    ["Root cause: cache"]
  );
  assert.equal(failure(["comment", "delete", comment.id], 2).code, "usage");
  ok(AnySchema, ["comment", "delete", comment.id, "--yes"]);
  assert.deepEqual(
    ok(Schema.Array(Schema.Unknown), ["comment", "list", issue.key]),
    []
  );

  const attachment = path.join(home, "notes.txt");

  await writeFile(attachment, `attached ${run}`);

  const attached = ok(
    Schema.Struct({
      attachments: Schema.Array(
        looseStruct({ id: Schema.String, url: Schema.String })
      ),
      issue: IssueSchema,
    }),
    ["issue", "attach", issue.key, attachment, "--inline"]
  );

  const [file] = attached.attachments;

  assert.ok(
    file !== undefined &&
      attached.issue.description.endsWith(`[notes.txt](${file.url})`)
  );

  const downloaded = path.join(home, "downloaded.txt");

  ok(AnySchema, ["attachment", "download", file.id, "-o", downloaded]);
  assert.equal(await readFile(downloaded, "utf-8"), `attached ${run}`);
  assert.deepEqual(
    ok(Schema.Array(IdSchema), [
      "attachment",
      "list",
      "--issue",
      issue.key,
    ]).map(({ id }) => id),
    [file.id]
  );
  ok(AnySchema, ["attachment", "delete", file.id, "--yes"]);
  assert.deepEqual(
    ok(Schema.Array(Schema.Unknown), [
      "attachment",
      "list",
      "--issue",
      issue.key,
    ]),
    []
  );

  assert.ok(
    ok(ListSchema, [
      "issue",
      "list",
      "-q",
      `CLI smoke ${run}`,
      "-s",
      "Todo",
    ]).some(({ key }) => key === issue.key)
  );
  assert.ok(
    ok(ListSchema, ["issue", "list", "-w", "acme", priority, "high"]).some(
      ({ key }) => key === second.key
    )
  );
  assert.ok(
    ok(
      Schema.Struct({
        issues: ListSchema,
        pages: Schema.Array(Schema.Unknown),
        semantic: Schema.Boolean,
      }),
      ["search", issue.key]
    ).issues[0]?.key === issue.key
  );
  assert.equal(
    flint(["issue", "branch", issue.key]).stdout.trim(),
    `alice/${issue.key}-cli-smoke-${run}`
  );
  assert.ok(
    ok(Schema.Array(looseStruct({ kind: Schema.String })), [
      "issue",
      "activity",
      issue.key,
    ]).length > 5
  );
  assert.equal(
    ok(IssueSchema, [
      "api",
      "PATCH",
      `/issues/${issue.key}`,
      "-F",
      "priority=3",
    ]).priority,
    3
  );

  const deleted = ok(Schema.Array(IssueSchema), [
    "issue",
    "delete",
    issue.key,
    second.key,
    "--yes",
  ]);

  assert.ok(deleted.every((item) => item.deletedAt !== null));
  assert.equal(
    failure(["issue", "delete", second.key, "--yes"], 1).code,
    "deleted"
  );
  assert.equal(
    ok(IssueSchema, ["issue", "restore", issue.key]).deletedAt,
    null
  );
  ok(IssueSchema, ["issue", "delete", issue.key, "--yes"]);

  return [issue.key, second.key];
};

const TrashSchema = looseStruct({
  issues: Schema.Array(looseStruct({ key: Schema.String })),
  pages: Schema.Array(looseStruct({ id: Schema.String })),
});

const wikiFlows = async () => {
  const page = `cli-smoke-${run}/notes`;

  const created = ok(
    PageSchema,
    ["wiki", "put", page, "-F", "-", "-t", "Smoke page"],
    "# Draft"
  );

  assert.equal(flint(["wiki", "get", page, "--raw"]).stdout, "# Draft\n");
  assert.equal(
    ok(PageSchema, ["wiki", "get", `cli-smoke-${run}`]).kind,
    "folder"
  );

  const appended = ok(PageSchema, ["wiki", "append", page, "-", "line"]);

  assert.equal(appended.body, "# Draft\n- line");

  const stale = failure([
    "wiki",
    "put",
    page,
    "-d",
    "stale",
    "--id",
    created.id,
    "--base-revision",
    String(created.revision),
  ]);

  assert.equal(stale.code, "conflict");
  assert.equal(stale.current?.revision, appended.revision);

  ok(PageSchema, [
    "wiki",
    "put",
    page,
    "-d",
    "fresh",
    "--id",
    created.id,
    "--base-revision",
    String(appended.revision),
  ]);

  const [latest] = ok(
    Schema.Array(
      looseStruct({ revision: Schema.Number, viaApi: Schema.Boolean })
    ),
    ["wiki", "history", page]
  );

  assert.equal(latest?.viaApi, true);

  const restored = ok(PageSchema, [
    "wiki",
    "restore",
    page,
    String(latest.revision),
  ]);

  assert.deepEqual(
    [restored.body, restored.revision],
    ["fresh", latest.revision]
  );

  const picture = path.join(home, "dot.png");

  await writePng(picture, 2);

  const pictured = ok(
    Schema.Struct({
      attachments: Schema.Array(looseStruct({ url: Schema.String })),
      page: PageSchema,
    }),
    ["wiki", "attach", page, picture, "--inline"]
  );

  assert.ok(
    pictured.page.body.endsWith(`![dot.png](${pictured.attachments[0]?.url})\n`)
  );
  assert.equal(
    ok(Schema.Array(Schema.Unknown), ["attachment", "list", "--page", page])
      .length,
    1
  );

  ok(PageSchema, [
    "wiki",
    "folder",
    `cli-smoke-${run}/archive`,
    "-t",
    "Archive",
  ]);

  const moved = ok(PageSchema, [
    "wiki",
    "move",
    page,
    `cli-smoke-${run}/archive/notes`,
  ]);

  assert.deepEqual(
    [moved.id, moved.path],
    [created.id, `cli-smoke-${run}/archive/notes`]
  );
  assert.deepEqual(
    ok(Schema.Array(looseStruct({ path: Schema.String })), [
      "wiki",
      "tree",
      "--prefix",
      `cli-smoke-${run}`,
    ]).map((item) => item.path),
    [
      `cli-smoke-${run}`,
      `cli-smoke-${run}/archive`,
      `cli-smoke-${run}/archive/notes`,
    ]
  );
  assert.match(
    flint(["wiki", "tree", "--prefix", `cli-smoke-${run}`, "--human"]).stdout,
    /^ {4}notes +Smoke page$/mu
  );
  assert.equal(failure(["wiki", "get", page]).code, "not_found");
  assert.equal(
    failure(["wiki", "delete", `cli-smoke-${run}`], 2).code,
    "usage"
  );

  const trashed = ok(looseStruct({ id: Schema.String }), [
    "wiki",
    "delete",
    `cli-smoke-${run}`,
    "--yes",
  ]);

  assert.equal(failure(["wiki", "get", moved.path]).code, "not_found");
  assert.ok(
    ok(TrashSchema, ["trash", "list"]).pages.some(({ id }) => id === trashed.id)
  );
  ok(AnySchema, ["trash", "restore", trashed.id]);
  ok(AnySchema, ["wiki", "get", moved.path]);
  ok(AnySchema, ["wiki", "delete", `cli-smoke-${run}`, "--yes"]);
  assert.equal(failure(["trash", "delete", trashed.id], 2).code, "usage");
  ok(AnySchema, ["trash", "delete", trashed.id, "--yes"]);
  assert.equal(failure(["trash", "restore", trashed.id]).code, "not_found");

  return `cli-smoke-${run}`;
};

const workspaceFlows = async () => {
  const slug = `smoke-${run}`;

  const key = `S${run
    .slice(-3)
    .toUpperCase()
    .replaceAll(/[^A-Z0-9]/gu, "X")}`;

  ok(looseStruct({ role: Schema.Literal("admin") }), [
    "workspace",
    "create",
    slug,
    "--name",
    "Smoke",
    "--demo",
  ]);

  try {
    assert.ok(
      ok(Schema.Array(looseStruct({ slug: Schema.String })), [
        "workspace",
        "list",
      ]).some((item) => item.slug === slug)
    );
    assert.equal(
      ok(looseStruct({ name: Schema.String }), [
        "workspace",
        "update",
        "-w",
        slug,
        "--name",
        "Smoke renamed",
        "--color",
        "teal",
      ]).name,
      "Smoke renamed"
    );

    const logo = path.join(home, "logo.png");

    await writePng(logo, 8);
    assert.match(
      ok(looseStruct({ logoUrl: Schema.String }), [
        "workspace",
        "logo",
        logo,
        "-w",
        slug,
      ]).logoUrl,
      /^\/files\//u
    );
    assert.equal(
      ok(looseStruct({ logoUrl: Schema.NullOr(Schema.String) }), [
        "workspace",
        "logo",
        "--remove",
        "--yes",
        "-w",
        slug,
      ]).logoUrl,
      null
    );

    ok(ProjectSchema, [
      "project",
      "create",
      key,
      "--name",
      "Smoke",
      "-w",
      slug,
      "--icon",
      "rocket",
    ]);
    assert.equal(
      ok(looseStruct({ name: Schema.String }), [
        "project",
        "update",
        key,
        "--name",
        "Smoked",
      ]).name,
      "Smoked"
    );
    assert.deepEqual(
      ok(Schema.Array(looseStruct({ name: Schema.String })), [
        "project",
        "list",
        "-w",
        slug,
      ])
        .map((item) => item.name)
        .toSorted(),
      ["Getting started", "Smoked"]
    );
    ok(AnySchema, ["project", "delete", key, "--yes"]);

    const label = ok(IdSchema, [
      "label",
      "create",
      "Smoke",
      "-w",
      slug,
      "-c",
      "red",
    ]);

    assert.equal(
      ok(looseStruct({ color: Schema.String }), [
        "label",
        "update",
        "smoke",
        "-w",
        slug,
        "-c",
        "blue",
      ]).color,
      "blue"
    );
    ok(AnySchema, ["label", "delete", label.id, "-w", slug, "--yes"]);

    ok(looseStruct({ username: Schema.Literal("bob") }), [
      "member",
      "add",
      "@bob",
      "-w",
      slug,
    ]);
    assert.equal(
      ok(looseStruct({ role: Schema.String }), [
        "member",
        "update",
        "bob",
        "--role",
        "admin",
        "-w",
        slug,
      ]).role,
      "admin"
    );
    ok(AnySchema, ["member", "remove", "bob", "-w", slug, "--yes"]);
    assert.deepEqual(
      ok(Schema.Array(looseStruct({ username: Schema.String })), [
        "member",
        "list",
        "-w",
        slug,
      ]).map((item) => item.username),
      ["alice"]
    );

    const restricted = ok(
      looseStruct({
        id: Schema.String,
        token: Schema.String,
        workspaces: Schema.Array(looseStruct({ slug: Schema.String })),
      }),
      ["token", "create", `smoke-${run}`, "-w", slug, "-w", "acme"]
    );

    assert.deepEqual(
      restricted.workspaces.map((item) => item.slug).toSorted(),
      ["acme", slug].toSorted()
    );

    assert.ok(
      ok(Schema.Array(IdSchema), ["token", "list"]).some(
        (item) => item.id === restricted.id
      )
    );
    ok(AnySchema, ["token", "revoke", restricted.id, "--yes"]);
  } finally {
    ok(AnySchema, ["workspace", "delete", slug, "--yes"]);
  }

  assert.equal(failure(["workspace", "view", "-w", slug]).code, "not_found");
};

const cliFlows = () => {
  assert.equal(failure(["issue", "frobnicate"], 2).code, "usage");
  assert.equal(failure(["issue"], 2).code, "usage");
  assert.equal(
    failure(["issue", "create", "-t", "x", ifVersion, "1"], 2).code,
    "usage"
  );
  assert.equal(failure(["issue", "update", "ENG-1"], 2).code, "usage");
  assert.equal(failure(["whoami", "extra"], 2).code, "usage");
  assert.equal(failure(["wiki", "delete", "a", "b", "--yes"], 2).code, "usage");
  assert.equal(
    failure(["issue", "update", "ENG-1", priority, "huge"], 2).code,
    "usage"
  );
  assert.equal(failure(["link", "-w", "acme", "-p", "NOPE"]).code, "not_found");
  assert.equal(failure(["api", "GET", "/issues/ENG-999999"]).code, "not_found");
  assert.ok(flint(["skill"]).stdout.startsWith("# Flint CLI guide"));
  assert.match(flint(["--help"]).stdout, /Exit codes/u);
  assert.match(flint(["whoami", "--human"]).stdout, /^@alice /u);

  for (const shell of ["bash", "zsh", "fish"]) {
    assert.match(flint(["completion", shell]).stdout, /__complete/u);
  }

  assert.ok(
    lines(["__complete", "--", "issue", "up"]).includes(
      "update\tChange one issue, or the same properties of several (bulk)"
    )
  );
  assert.ok(
    lines(["__complete", "--", "issue", "update", "--pr"]).some((line) =>
      line.startsWith("--priority\t")
    )
  );
  assert.ok(
    lines(["__complete", "--", "issue", "update", priority, ""]).includes(
      "urgent"
    )
  );
};

try {
  ok(
    looseStruct({ username: Schema.Literal("alice") }),
    [
      "login",
      "--url",
      url,
      ...(new URL(url).protocol === "http:" ? ["--insecure"] : []),
    ],
    `${token.token}\n`
  );
  ok(AnySchema, ["link", "-w", "acme", "-p", "eng"]);
  assert.ok(ok(Schema.Array(Schema.Unknown), ["member", "list"]).length > 0);

  const keys = await issueFlows();
  const wiki = await wikiFlows();

  await workspaceFlows();
  cliFlows();

  for (const key of keys) {
    ok(AnySchema, ["trash", "delete", key, "--yes"]);
  }

  console.info(
    `CLI smoke passed against ${url} with ${command.join(" ")} (${keys.join(", ")} and wiki ${wiki}, all purged)`
  );
} finally {
  await revokeToken(actor, token.id);
  await rm(home, { force: true, recursive: true });
  await shutdown();
}

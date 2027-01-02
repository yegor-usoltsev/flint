import { afterEach, beforeEach, expect, mock, test } from "bun:test";

import { constVoid } from "effect/Function";
import type { HttpApiGroup } from "effect/http-api";
import { HttpApi } from "effect/http-api";

import { FlintApi } from "~/contract/api";

import { db } from "../../test/db";
import {
  appRequest,
  createUser,
  fetchApi,
  resetDatabase,
  sessionCookieFor,
  stubGiteaUsers,
} from "../../test/helpers";
import {
  addMember,
  createComment,
  createIssue,
  createProject,
  createToken,
  createWorkspace,
  deleteIssue,
  deletePage,
  putPage,
  uploadFile,
} from "../../test/promises";

beforeEach(async () => {
  await resetDatabase();
  stubGiteaUsers();
});

afterEach(() => {
  mock.restore();
});

interface ContractCall {
  body?: object;
  file?: true;
  path: string;
}

type Call = ContractCall;

type ContractEndpoint =
  HttpApiGroup.Endpoints<
    typeof FlintApi extends HttpApi.HttpApi<string, infer Groups>
      ? Groups
      : never
  > extends infer E
    ? E extends { method: infer Method extends string; path: infer Path }
      ? `${Method} ${Path & string}`
      : never
    : never;

const unscoped = [
  "GET /api/v1/me",
  "GET /api/v1/me/tokens",
  "GET /api/v1/workspaces",
  "POST /api/v1/workspaces",
] as const;

type ScopedContractEndpoint = Exclude<
  ContractEndpoint,
  (typeof unscoped)[number]
>;

const issueBody = {
  assigneeId: null,
  description: "",
  labelIds: [],
  priority: 0,
  title: "Secret",
} satisfies Parameters<typeof createIssue>[2];

const multipart = async () => {
  const form = new FormData();

  form.set("file", new File(["hello"], "notes.txt", { type: "text/plain" }));

  const body = await new Response(form).arrayBuffer();
  const [delimiter = ""] = new TextDecoder().decode(body).split("\r\n", 1);

  return {
    body,
    headers: {
      "content-length": String(body.byteLength),
      "content-type": `multipart/form-data; boundary=${delimiter.slice(2)}`,
    },
  };
};

const setup = async () => {
  const root = { userId: await createUser("root") };
  const alice = { userId: await createUser("alice") };
  const mallory = { userId: await createUser("mallory") };

  await createWorkspace(root, { name: "Acme", slug: "acme" });
  await createWorkspace(mallory, { name: "Globex", slug: "globex" });
  await addMember(root, "acme", { role: "admin", username: "alice" });
  await addMember(mallory, "globex", { role: "member", username: "alice" });
  await createProject(root, "acme", { color: "blue", key: "ENG", name: "E" });

  const issue = await createIssue(root, "ENG", issueBody);
  const comment = await createComment(root, issue.key, { body: "hidden" });
  const trashed = await createIssue(root, "ENG", issueBody);

  await deleteIssue(root, trashed.key);

  const page = await putPage(root, { path: "plans", slug: "acme" }, {});
  const old = await putPage(root, { path: "old", slug: "acme" }, {});

  await deletePage(root, "acme", "old");

  const attachment = await uploadFile(
    root,
    { issueKey: issue.key },
    new File(["hello"], "notes.txt", { type: "text/plain" })
  );

  const [label] = await db<{ id: string }[]>`
    select l.id from labels l join workspaces w on w.id = l.workspace_id
    where w.slug = 'acme' limit 1
  `;

  const rootToken = await createToken(root, { name: "root" });

  const aliceGlobex = await createToken(alice, {
    name: "globex only",
    workspace: "globex",
  });

  const aliceReadOnly = await createToken(alice, {
    name: "read only",
    readOnly: true,
  });

  return {
    aliceGlobex: `Bearer ${aliceGlobex.token}`,
    aliceReadOnly: `Bearer ${aliceReadOnly.token}`,
    ids: {
      attachmentId: attachment.id,
      commentId: comment.id,
      issueKey: issue.key,
      labelId: label?.id ?? "",
      oldPageId: old.id,
      pageId: page.id,
      tokenId: rootToken.id,
      trashedKey: trashed.key,
    },
    alice: await sessionCookieFor(alice.userId),
    mallory: await sessionCookieFor(mallory.userId),
  };
};

type Ids = Awaited<ReturnType<typeof setup>>["ids"];

const contractCalls = (
  ids: Ids
): Record<ScopedContractEndpoint, ContractCall> => {
  const issue = `/api/v1/issues/${ids.issueKey}`;
  const workspace = "/api/v1/workspaces/acme";
  const project = "/api/v1/projects/ENG";
  const label = `/api/v1/labels/${ids.labelId}`;
  const member = `${workspace}/members/alice`;
  const token = `/api/v1/me/tokens/${ids.tokenId}`;
  const comment = `/api/v1/comments/${ids.commentId}`;
  const page = `/api/v1/wiki/${ids.pageId}`;
  const wikiPath = `${workspace}/wiki/plans`;

  return {
    "DELETE /api/v1/attachments/:attachmentId": {
      path: `/api/v1/attachments/${ids.attachmentId}`,
    },
    "GET /api/v1/issues/:issueKey/attachments": {
      path: `${issue}/attachments`,
    },
    "GET /api/v1/wiki/:pageId/attachments": { path: `${page}/attachments` },
    "POST /api/v1/issues/:issueKey/attachments": {
      file: true,
      path: `${issue}/attachments`,
    },
    "POST /api/v1/projects/:key/attachments": {
      file: true,
      path: `${project}/attachments`,
    },
    "POST /api/v1/wiki/:pageId/attachments": {
      file: true,
      path: `${page}/attachments`,
    },
    "DELETE /api/v1/labels/:labelId": { path: label },
    "DELETE /api/v1/me/tokens/:tokenId": { path: token },
    "DELETE /api/v1/projects/:key": { path: project },
    "DELETE /api/v1/workspaces/:slug": { path: workspace },
    "DELETE /api/v1/workspaces/:slug/logo": { path: `${workspace}/logo` },
    "DELETE /api/v1/workspaces/:slug/members/:username": { path: member },
    "GET /api/v1/projects/:key": { path: project },
    "GET /api/v1/workspaces/:slug": { path: workspace },
    "GET /api/v1/workspaces/:slug/labels": { path: `${workspace}/labels` },
    "GET /api/v1/workspaces/:slug/members": { path: `${workspace}/members` },
    "GET /api/v1/workspaces/:slug/presence": { path: `${workspace}/presence` },
    "GET /api/v1/workspaces/:slug/projects": { path: `${workspace}/projects` },
    "PATCH /api/v1/labels/:labelId": { body: { name: "Taken" }, path: label },
    "PATCH /api/v1/projects/:key": { body: { name: "Taken" }, path: project },
    "PATCH /api/v1/workspaces/:slug": {
      body: { name: "Taken" },
      path: workspace,
    },
    "PATCH /api/v1/workspaces/:slug/members/:username": {
      body: { role: "member" },
      path: member,
    },
    "POST /api/v1/me/tokens": {
      body: { name: "into acme", workspace: "acme" },
      path: "/api/v1/me/tokens",
    },
    "POST /api/v1/workspaces/:slug/labels": {
      body: { color: "red", name: "Spam" },
      path: `${workspace}/labels`,
    },
    "POST /api/v1/workspaces/:slug/members": {
      body: { role: "admin", username: "mallory" },
      path: `${workspace}/members`,
    },
    "POST /api/v1/workspaces/:slug/presence": {
      body: { tab: ids.pageId, targetIds: [ids.pageId] },
      path: `${workspace}/presence`,
    },
    "POST /api/v1/workspaces/:slug/projects": {
      body: { color: "red", key: "SPAM", name: "Spam" },
      path: `${workspace}/projects`,
    },
    "PUT /api/v1/workspaces/:slug/logo": {
      file: true,
      path: `${workspace}/logo`,
    },
    "DELETE /api/v1/issues/:issueKey": { path: issue },
    "GET /api/v1/issues/:issueKey": { path: issue },
    "GET /api/v1/issues/:issueKey/activity": { path: `${issue}/activity` },
    "GET /api/v1/projects/:key/issue-counts": {
      path: "/api/v1/projects/ENG/issue-counts",
    },
    "GET /api/v1/projects/:key/issues": { path: "/api/v1/projects/ENG/issues" },
    "GET /api/v1/workspaces/:slug/issues": {
      path: "/api/v1/workspaces/acme/issues",
    },
    "PATCH /api/v1/issues/:issueKey": { body: { title: "Taken" }, path: issue },
    "POST /api/v1/issues/:issueKey/restore": {
      path: `/api/v1/issues/${ids.trashedKey}/restore`,
    },
    "POST /api/v1/projects/:key/issues": {
      body: issueBody,
      path: "/api/v1/projects/ENG/issues",
    },
    "DELETE /api/v1/comments/:commentId": { path: comment },
    "GET /api/v1/comments/:commentId": { path: comment },
    "PATCH /api/v1/comments/:commentId": {
      body: { body: "edited" },
      path: comment,
    },
    "GET /api/v1/issues/:issueKey/comments": { path: `${issue}/comments` },
    "POST /api/v1/issues/:issueKey/comments": {
      body: { body: "spam" },
      path: `${issue}/comments`,
    },
    "POST /api/v1/projects/:key/triage": {
      body: { title: "Sort me" },
      path: `${project}/triage`,
    },
    "GET /api/v1/workspaces/:slug/stream": { path: `${workspace}/stream` },
    "GET /api/v1/workspaces/:slug/search": {
      path: `${workspace}/search?q=secret`,
    },
    "GET /api/v1/workspaces/:slug/trash": { path: `${workspace}/trash` },
    "DELETE /api/v1/trash/issues/:issueKey": {
      path: `/api/v1/trash/issues/${ids.trashedKey}`,
    },
    "DELETE /api/v1/trash/wiki/:pageId": {
      path: `/api/v1/trash/wiki/${ids.oldPageId}`,
    },
    "GET /api/v1/workspaces/:slug/wiki": { path: `${workspace}/wiki` },
    "DELETE /api/v1/workspaces/:slug/wiki/:path": { path: wikiPath },
    "GET /api/v1/workspaces/:slug/wiki/:path": { path: wikiPath },
    "PATCH /api/v1/workspaces/:slug/wiki/:path": {
      body: { append: "taken" },
      path: wikiPath,
    },
    "PUT /api/v1/workspaces/:slug/wiki/:path": {
      body: { body: "taken" },
      path: wikiPath,
    },
    "DELETE /api/v1/wiki/:pageId": { path: page },
    "GET /api/v1/wiki/:pageId": { path: page },
    "GET /api/v1/wiki/:pageId/revisions": { path: `${page}/revisions` },
    "GET /api/v1/wiki/:pageId/revisions/:revision": {
      path: `${page}/revisions/1`,
    },
    "POST /api/v1/wiki/:pageId/move": {
      body: { path: "moved" },
      path: `${page}/move`,
    },
    "POST /api/v1/wiki/:pageId/restore": {
      path: `/api/v1/wiki/${ids.oldPageId}/restore`,
    },
    "POST /api/v1/wiki/:pageId/revisions/:revision/restore": {
      path: `${page}/revisions/1/restore`,
    },
  };
};

const allCalls = (ids: Ids): [string, Call][] => [
  ...Object.entries(contractCalls(ids)),
  ["GET /files/:fileId", { path: `/files/${ids.attachmentId}` }],
];

const payload = async (
  call: Pick<ContractCall, "body" | "file">
): Promise<{
  body: ArrayBuffer | string | null;
  headers: Record<string, string>;
}> => {
  if (call.file === true) {
    return await multipart();
  }

  return call.body === undefined
    ? { body: null, headers: {} }
    : {
        body: JSON.stringify(call.body),
        headers: { "content-type": "application/json" },
      };
};

const send = async (auth: string, endpoint: string, call: Call) => {
  const [method] = endpoint.split(" ");
  const { body, headers } = await payload(call);

  const credentials: Record<string, string> = auth.startsWith("Bearer ")
    ? { authorization: auth }
    : { cookie: auth, "sec-fetch-site": "same-origin" };

  const init = { body, method, headers: { ...credentials, ...headers } };

  const response = await fetchApi(appRequest(call.path, init));

  return { endpoint, status: response.status, text: await response.text() };
};

const tables = [
  "api_token_workspaces",
  "api_tokens",
  "attachments",
  "comments",
  "invites",
  "issue_events",
  "issue_labels",
  "issues",
  "labels",
  "projects",
  "wiki_pages",
  "wiki_revisions",
  "workspace_members",
  "workspaces",
];

const snapshot = async () =>
  await Promise.all(
    tables.map(async (table) => {
      const [row] = await db<{ rows: unknown }[]>`
        select coalesce(jsonb_agg(to_jsonb(t) - 'last_used_at' order by t::text), '[]') as rows
        from ${db(table)} t
      `;

      return [table, row?.rows];
    })
  );

test.each([
  ["an admin of another workspace", "mallory"],
  ["a token restricted to another workspace", "aliceGlobex"],
] as const)(
  "every workspace endpoint answers 404 to %s and changes nothing",
  async (_who, credential) => {
    const context = await setup();
    const auth = context[credential];
    const before = await snapshot();

    const answers = await Promise.all(
      allCalls(context.ids).map(
        async ([endpoint, call]) => await send(auth, endpoint, call)
      )
    );

    expect(answers.filter(({ status }) => status !== 404)).toEqual([]);
    expect(
      answers.filter(({ text }) => !text.includes('"code":"not_found"'))
    ).toEqual([]);
    expect(await snapshot()).toEqual(before);
  }
);

test("every contract endpoint has an outsider scenario", () => {
  const declared: string[] = [];

  HttpApi.reflect(FlintApi, {
    onEndpoint: ({ endpoint }) => {
      declared.push(`${endpoint.method} ${endpoint.path}`);
    },
    onGroup: constVoid,
  });

  const ids: Ids = {
    attachmentId: "",
    commentId: "",
    issueKey: "",
    labelId: "",
    oldPageId: "",
    pageId: "",
    tokenId: "",
    trashedKey: "",
  };

  expect([...Object.keys(contractCalls(ids)), ...unscoped].toSorted()).toEqual(
    declared.toSorted()
  );
});

test("the same reads succeed for an admin of the workspace", async () => {
  const { alice, ids } = await setup();

  const reads = allCalls(ids).filter(
    ([endpoint]) =>
      endpoint.startsWith("GET ") &&
      endpoint !== "GET /api/v1/workspaces/:slug/stream"
  );

  const answers = await Promise.all(
    reads.map(async ([endpoint, call]) => await send(alice, endpoint, call))
  );

  expect(answers.filter(({ status }) => status !== 200)).toEqual([]);
});

test("a read-only token reads everything its owner can and changes nothing", async () => {
  const { aliceReadOnly, ids } = await setup();
  const before = await snapshot();

  const calls: [string, Call][] = [
    ...allCalls(ids).filter(
      ([endpoint]) => endpoint !== "GET /api/v1/workspaces/:slug/stream"
    ),
    ["GET /api/v1/me", { path: "/api/v1/me" }],
    ["GET /api/v1/me/tokens", { path: "/api/v1/me/tokens" }],
    ["GET /api/v1/workspaces", { path: "/api/v1/workspaces" }],
    [
      "POST /api/v1/workspaces",
      { body: { name: "New", slug: "new-co" }, path: "/api/v1/workspaces" },
    ],
  ];

  const answers = await Promise.all(
    calls.map(
      async ([endpoint, call]) => await send(aliceReadOnly, endpoint, call)
    )
  );

  expect(
    answers.filter(
      ({ endpoint, status }) =>
        status !== (endpoint.startsWith("GET ") ? 200 : 403)
    )
  ).toEqual([]);
  expect(await snapshot()).toEqual(before);
});

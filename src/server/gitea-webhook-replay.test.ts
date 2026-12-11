import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readdirSync } from "node:fs";
import path from "node:path";

import { Schema } from "effect";

import { Route as webhookRoute } from "~/routes/api/webhooks/gitea";

import { db } from "../../test/db";
import {
  appRequest,
  callRoute,
  createUser,
  resetDatabase,
  stubGiteaUsers,
} from "../../test/helpers";
import {
  createIssue,
  createProject,
  createWorkspace,
} from "../../test/promises";
import { parse } from "../../test/schema";

const liveDir = path.join(import.meta.dir, "../../test/fixtures/gitea/live");

const DeliverySchema = Schema.Struct({
  gitea: Schema.Literal("28.4.0"),
  headers: Schema.Struct({
    "content-type": Schema.String,
    "x-gitea-delivery": Schema.String,
    "x-gitea-event": Schema.String,
    "x-gitea-event-type": Schema.String,
  }),
  payload: Schema.Unknown,
});

const recorded = await Promise.all(
  readdirSync(liveDir)
    .toSorted()
    .map(async (name) => ({
      name,
      ...parse(
        DeliverySchema,
        JSON.parse(await Bun.file(path.join(liveDir, name)).text())
      ),
    }))
);

type Recorded = (typeof recorded)[number];

beforeEach(async () => {
  await resetDatabase();
  stubGiteaUsers();
});

afterEach(() => {
  mock.restore();
});

const setup = async () => {
  const root = { userId: await createUser("root") };

  await createWorkspace(root, { name: "Acme", slug: "acme" });
  await createProject(root, "acme", { color: "blue", key: "HOOK", name: "H" });

  for (let number = 1; number <= 5; number += 1) {
    // oxlint-disable-next-line no-await-in-loop -- Issue numbers follow creation order.
    await createIssue(root, "HOOK", {
      assigneeId: null,
      description: "",
      labelIds: [],
      priority: 0,
      title: `Issue ${number}`,
    });
  }
};

const replay = async (delivery: Recorded) => {
  const body = JSON.stringify(delivery.payload);

  const response = await callRoute(
    webhookRoute,
    appRequest("/api/webhooks/gitea", {
      body,
      headers: {
        ...delivery.headers,
        "x-gitea-signature": createHmac("sha256", "test-webhook-secret")
          .update(body)
          .digest("hex"),
      },
      method: "POST",
    })
  );

  const json: unknown = await response.json();

  return { body: json, name: delivery.name, status: response.status };
};

const replayAll = async (deliveries: readonly Recorded[]) => {
  const answers = [];

  for (const delivery of deliveries) {
    // oxlint-disable-next-line no-await-in-loop -- Deliveries are replayed one at a time, like Gitea's queue.
    answers.push(await replay(delivery));
  }

  return answers;
};

const short = (sha: string | null) => sha?.slice(0, 7) ?? null;

const storedState = async () => {
  const links = await db<
    {
      externalId: string;
      headSha: string | null;
      issue: string;
      kind: string;
      ref: string | null;
      state: string | null;
      title: string;
    }[]
  >`
    select p.key || '-' || i.number as issue, g.kind,
      g.external_id as "externalId", g.ref, g.head_sha as "headSha", g.state,
      g.title
    from git_links g
    join issues i on i.id = g.issue_id
    join projects p on p.id = i.project_id
    order by issue, g.kind, g.external_id
  `;

  const statuses = await db<{ context: string; sha: string; state: string }[]>`
    select sha, context, state from commit_statuses order by sha, context
  `;

  return {
    links: links.map((link) => ({
      ...link,
      externalId:
        link.kind === "commit"
          ? (short(link.externalId) ?? "")
          : link.externalId,
      headSha: short(link.headSha),
    })),
    statuses: statuses.map((status) => ({ ...status, sha: short(status.sha) })),
  };
};

const featureBranch = "HOOK-1-live-replay";
const abandonedBranch = "HOOK-5-abandoned";

const inOrder = {
  links: [
    {
      externalId: featureBranch,
      headSha: null,
      issue: "HOOK-1",
      kind: "branch",
      ref: null,
      state: "deleted",
      title: featureBranch,
    },
    {
      externalId: "1433c14",
      headSha: "1433c14",
      issue: "HOOK-1",
      kind: "commit",
      ref: "release",
      state: null,
      title:
        "Merge pull request 'HOOK-1 and HOOK-4 Live replay' (#1) from HOOK-1-live-replay into release",
    },
    {
      externalId: "493cba3",
      headSha: "493cba3",
      issue: "HOOK-1",
      kind: "commit",
      ref: featureBranch,
      state: null,
      title: "Tidy the note",
    },
    {
      externalId: "87e0411",
      headSha: "493cba3",
      issue: "HOOK-1",
      kind: "commit",
      ref: featureBranch,
      state: null,
      title: "HOOK-1 Add a note",
    },
    {
      externalId: "eba9130",
      headSha: "493cba3",
      issue: "HOOK-1",
      kind: "commit",
      ref: featureBranch,
      state: null,
      title: "Fix the note",
    },
    {
      externalId: "1",
      headSha: "493cba3",
      issue: "HOOK-1",
      kind: "pull_request",
      ref: null,
      state: "merged",
      title: "HOOK-1 and HOOK-4 Live replay",
    },
    {
      externalId: "eba9130",
      headSha: "493cba3",
      issue: "HOOK-2",
      kind: "commit",
      ref: featureBranch,
      state: null,
      title: "Fix the note",
    },
    {
      externalId: "1433c14",
      headSha: "1433c14",
      issue: "HOOK-4",
      kind: "commit",
      ref: "release",
      state: null,
      title:
        "Merge pull request 'HOOK-1 and HOOK-4 Live replay' (#1) from HOOK-1-live-replay into release",
    },
    {
      externalId: "1",
      headSha: "493cba3",
      issue: "HOOK-4",
      kind: "pull_request",
      ref: null,
      state: "merged",
      title: "HOOK-1 and HOOK-4 Live replay",
    },
    {
      externalId: abandonedBranch,
      headSha: null,
      issue: "HOOK-5",
      kind: "branch",
      ref: null,
      state: "deleted",
      title: abandonedBranch,
    },
    {
      externalId: "096c935",
      headSha: "096c935",
      issue: "HOOK-5",
      kind: "commit",
      ref: abandonedBranch,
      state: null,
      title: "Try HOOK-5",
    },
    {
      externalId: "2",
      headSha: "096c935",
      issue: "HOOK-5",
      kind: "pull_request",
      ref: null,
      state: "closed",
      title: "Try something",
    },
  ],
  statuses: [
    { context: "ci/test", sha: "493cba3", state: "success" },
    { context: "ci/test", sha: "eba9130", state: "success" },
  ],
};

test("every recorded live delivery is accepted in order and links what Gitea did", async () => {
  await setup();

  const answers = await replayAll(recorded);

  expect(answers.map(({ body, status }) => ({ body, status }))).toEqual(
    recorded.map(({ name }) => ({
      body: { status: name.includes("-tag") ? "ignored" : "processed" },
      status: 200,
    }))
  );
  expect(await storedState()).toEqual(inOrder);
});

test("a repeated delivery is a duplicate and changes nothing", async () => {
  await setup();
  await replayAll(recorded);

  const repeated = await replayAll(recorded);

  expect(new Set(repeated.map(({ body }) => JSON.stringify(body)))).toEqual(
    new Set([JSON.stringify({ status: "duplicate" })])
  );

  expect(await storedState()).toEqual(inOrder);
});

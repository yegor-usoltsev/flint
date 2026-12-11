import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readdirSync } from "node:fs";
import path from "node:path";

import { Schema } from "effect";

import { db } from "../../../../test/db";
import {
  appRequest,
  fetchApi,
  createUser,
  resetDatabase,
  stubGiteaUsers,
} from "../../../../test/helpers";
import {
  createIssue,
  createProject,
  createWorkspace,
} from "../../../../test/promises";
import { parse } from "../../../../test/schema";

const liveDir = path.join(
  import.meta.dir,
  "../../../../test/fixtures/gitea/live"
);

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

  const response = await fetchApi(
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

const shuffled = <T>(items: readonly T[], seed: number) => {
  let state = seed;

  const random = () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;

    return state / 2_147_483_648;
  };

  return items
    .map((item) => ({ item, key: random() }))
    .toSorted((left, right) => left.key - right.key)
    .map(({ item }) => item);
};

const named = (prefix: string) => {
  const delivery = recorded.find(({ name }) => name.startsWith(prefix));

  if (delivery === undefined) {
    throw new Error(`No recorded delivery ${prefix}`);
  }

  return delivery;
};

const featureBranch = "HOOK-1-live-replay";
const abandonedBranch = "HOOK-5-abandoned";

const inOrder = {
  links: [
    {
      externalId: featureBranch,
      headSha: "493cba3",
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
      headSha: "096c935",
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

test("a repeated delivery is a duplicate and a redelivery under a new id changes nothing", async () => {
  await setup();
  await replayAll(recorded);

  const repeated = await replayAll(recorded);

  expect(new Set(repeated.map(({ body }) => JSON.stringify(body)))).toEqual(
    new Set([JSON.stringify({ status: "duplicate" })])
  );

  const redelivered = await replayAll(
    recorded
      .filter(({ name }) => !/-(?:create|delete)-/u.test(name))
      .map((delivery) => ({
        ...delivery,
        headers: {
          ...delivery.headers,
          "x-gitea-delivery": Bun.randomUUIDv7(),
        },
      }))
  );

  expect(redelivered.every(({ status }) => status === 200)).toBe(true);
  expect(await storedState()).toEqual(inOrder);
});

const branchOf = (link: {
  externalId: string;
  kind: string;
  ref: string | null;
}) => {
  if (link.kind === "branch") {
    return link.externalId;
  }

  return link.ref ?? "";
};

test("a create or delete redelivered under a new id counts as another life: a branch pushed past its first commit loses its proven head, one that never moved keeps it", async () => {
  await setup();
  await replayAll(recorded);

  const redelivered = await replayAll(
    recorded
      .filter(({ name }) => /-(?:create|delete)-branch/u.test(name))
      .map((delivery) => ({
        ...delivery,
        headers: {
          ...delivery.headers,
          "x-gitea-delivery": Bun.randomUUIDv7(),
        },
      }))
  );

  const ambiguous = new Set<string>([featureBranch, "release"]);

  expect(redelivered.every(({ status }) => status === 200)).toBe(true);
  expect(await storedState()).toEqual({
    ...inOrder,
    links: inOrder.links.map((link) =>
      ambiguous.has(branchOf(link)) ? { ...link, headSha: null } : link
    ),
  });
});

const orders = (count: number) => [
  [...recorded].toReversed(),
  ...recorded.map((delivery) => [
    ...recorded.filter((other) => other !== delivery),
    delivery,
  ]),
  ...recorded.map((delivery) => [
    delivery,
    ...recorded.filter((other) => other !== delivery),
  ]),
  ...Array.from({ length: count }, (_, index) =>
    shuffled(
      [...recorded, ...shuffled(recorded, index + 1001).slice(0, 8)],
      index + 1
    )
  ),
];

test("in any order and with duplicates, the recorded deliveries end in the state of the in-order replay", async () => {
  const differing: string[] = [];
  const all = orders(60);

  for (const order of all) {
    // oxlint-disable-next-line no-await-in-loop -- Each order starts from an empty database.
    await resetDatabase();
    // oxlint-disable-next-line no-await-in-loop -- Each order starts from an empty database.
    await setup();

    // oxlint-disable-next-line no-await-in-loop -- Deliveries of one order run one at a time.
    const answers = await replayAll(order);

    expect(answers.every(({ status }) => status === 200)).toBe(true);

    // oxlint-disable-next-line no-await-in-loop -- The state is read after the order finished.
    if (!Bun.deepEquals(await storedState(), inOrder)) {
      differing.push(order.map(({ name }) => name.slice(0, 2)).join(" "));
    }
  }

  expect({ differing, orders: all.length }).toEqual({
    differing: [],
    orders: 2 * recorded.length + 61,
  });
}, 300_000);

const again = (prefix: string) => {
  const delivery = named(prefix);

  return {
    ...delivery,
    headers: { ...delivery.headers, "x-gitea-delivery": Bun.randomUUIDv7() },
  };
};

test("a late push does not move a head back or revive a deleted branch", async () => {
  await setup();
  await replayAll(recorded);

  const late = await replayAll(
    ["04-push", "05-push", "12-push", "24-push"].map(again)
  );

  expect(late.every(({ status }) => status === 200)).toBe(true);
  expect(await storedState()).toEqual(inOrder);
});

test("a create after a deletion, as Gitea's Restore branch sends, brings the branch back at that commit until it is deleted again", async () => {
  await setup();
  await replayAll(recorded);
  await replayAll([again("23-create")]);

  const restored = await storedState();

  expect(
    restored.links.find(({ externalId }) => externalId === abandonedBranch)
  ).toMatchObject({ headSha: "096c935", state: null });

  await replayAll([again("27-delete")]);
  expect(await storedState()).toEqual(inOrder);
});

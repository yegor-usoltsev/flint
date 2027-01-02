import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { createHmac } from "node:crypto";

import { Effect, Layer, Schema } from "effect";

import { post, WebhookDeliveriesLayer } from "~/server/webhooks/deliver";
import { isPublicAddress } from "~/server/webhooks/target";

import { config, restoreConfig } from "../../../test/config";
import { db } from "../../../test/db";
import {
  appRequest,
  createUser,
  fetchApi,
  resetDatabase,
  sendApi,
  sessionCookieFor,
  stubGiteaUsers,
} from "../../../test/helpers";
import {
  addMember,
  createComment,
  createIssue,
  createLabel,
  createProject,
  createToken,
  createWebhook,
  createWorkspace,
  deleteWebhook,
  deliverDue,
  getProject,
  listDeliveries,
  listWebhooks,
  purgeDeliveries,
  revokeToken,
  updateIssue,
} from "../../../test/promises";
import { runTest } from "../../../test/runtime";
import { looseStruct, parse } from "../../../test/schema";

beforeEach(async () => {
  await resetDatabase();
  stubGiteaUsers();
});

afterEach(() => {
  mock.restore();
  restoreConfig();
});

const setup = async () => {
  const root = { userId: await createUser("root") };

  await createWorkspace(root, { name: "Acme", slug: "acme" });
  await createProject(root, "acme", { color: "blue", key: "ENG", name: "E" });

  return root;
};

const receive = (
  answer: () => Promise<Response> | Response = () =>
    new Response(null, { status: 202 })
) => {
  const requests: { body: string; headers: Headers }[] = [];

  const server = Bun.serve({
    fetch: async (request) => {
      requests.push({ body: await request.text(), headers: request.headers });

      return await answer();
    },
    hostname: "127.0.0.1",
    port: 0,
  });

  const origin = `http://localhost:${server.port}`;

  config.webhookPrivateOrigins = [...config.webhookPrivateOrigins, origin];

  return {
    requests,
    url: `${origin}/hook`,
    [Symbol.asyncDispose]: async () => {
      await server.stop(true);
    },
  };
};

const PayloadSchema = looseStruct({ event: Schema.String, id: Schema.String });

const payloadOf = ({ body }: { body: string }) =>
  parse(Schema.fromJsonString(PayloadSchema), body);

const retryNow = async (webhookId: string) => {
  await db`update project_webhook_deliveries set next_attempt_at = now() where next_attempt_at is not null`;
  await deliverDue(webhookId);
};

test("only admins of the workspace set webhooks and read their log", async () => {
  const root = await setup();
  const bob = { userId: await createUser("bob") };

  await addMember(root, "acme", { role: "member", username: "bob" });

  const { id, secret } = await createWebhook(root, "ENG", {
    url: "https://1.1.1.1/hook",
  });

  const send = async (userId: string) => {
    const cookie = await sessionCookieFor(userId);

    return [
      await sendApi(cookie, "GET", "/api/v1/projects/ENG/webhooks"),
      await sendApi(cookie, "GET", `/api/v1/webhooks/${id}/deliveries`),
      await sendApi(cookie, "POST", "/api/v1/projects/ENG/webhooks", {
        body: { url: "https://1.1.1.1/second" },
      }),
      await sendApi(cookie, "DELETE", `/api/v1/webhooks/${id}`),
    ];
  };

  const refusals = await send(bob.userId);
  const answers = await send(root.userId);

  expect(refusals.map(({ status }) => status)).toEqual([403, 403, 403, 403]);

  expect(answers.map(({ status }) => status)).toEqual([200, 200, 201, 204]);
  expect(JSON.stringify(answers[0])).not.toContain(secret);
});

test("the list shows who added a webhook and whether a token did", async () => {
  const root = await setup();
  const url = "https://1.1.1.1/hook";
  const { id: tokenId, token } = await createToken(root, { name: "agent" });

  await createWebhook(root, "ENG", { url });

  const created = await fetchApi(
    appRequest("/api/v1/projects/ENG/webhooks", {
      body: JSON.stringify({ url }),
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      method: "POST",
    })
  );

  expect(created.status).toBe(201);

  const createdBy = { username: "root" };

  const webhooks = [
    { createdBy, viaApi: false },
    { createdBy, viaApi: true },
  ];

  expect(await listWebhooks(root, "ENG")).toMatchObject(webhooks);
  await revokeToken(root, tokenId);
  expect(await listWebhooks(root, "ENG")).toMatchObject(webhooks);
});

test.each([
  ["http://hooks.test/hook", "must use https"],
  ["https://localhost/hook", "public address"],
  ["https://127.0.0.1/hook", "public address"],
  ["https://0x7f.1/hook", "public address"],
  ["https://[::1]/hook", "public address"],
  ["https://[::ffff:10.0.0.1]/hook", "public address"],
  ["https://100.100.1.1/hook", "public address"],
  ["https://169.254.169.254/latest", "public address"],
  ["https://missing.invalid/hook", "public address"],
  ["https://user:secret@1.1.1.1/hook", "without a user name"],
  ["mailto:hooks@example.test", "must look like"],
])("a webhook to %s is refused", async (url, message) => {
  const root = await setup();

  const answer = await sendApi(
    await sessionCookieFor(root.userId),
    "POST",
    "/api/v1/projects/ENG/webhooks",
    { body: { url } }
  );

  expect(answer.status).toBe(400);
  expect(JSON.stringify(answer.body)).toContain(message);
});

test("only addresses that the public internet routes are public", () => {
  const unrouted =
    "0.0.0.0 10.1.2.3 100.64.0.1 100.127.255.255 172.31.0.1 192.168.1.1 198.19.0.1 224.0.0.1 255.255.255.255 :: ::1 ::ffff:8.8.8.8 64:ff9b::a00:1 2001::1 2001:db8::1 2002:a00:1:: fc00::1 fe80::1 ff02::1";

  const routed =
    "1.1.1.1 100.63.255.255 100.128.0.1 172.32.0.1 223.255.255.255 2001:4860:4860::8888 2606:4700:4700::1111";

  expect(unrouted.split(" ").filter(isPublicAddress)).toEqual([]);
  expect(routed.split(" ").filter(isPublicAddress).join(" ")).toBe(routed);
});

test("a receiver gets signed events for new issues, statuses, labels and comments, and nothing else", async () => {
  const root = await setup();
  await using receiver = receive();
  const webhook = await createWebhook(root, "ENG", { url: receiver.url });

  const label = await createLabel(root, "acme", {
    color: "red",
    name: "Agent",
  });

  const { statuses } = await getProject(root, "ENG");
  const [backlog, todo] = statuses;
  const issue = await createIssue(root, "ENG", { title: "Ship “it”" });

  await updateIssue(root, issue.key, { title: "Ship it", priority: 2 });
  await updateIssue(root, issue.key, {
    addLabelIds: [label.id],
    statusId: todo?.id,
  });
  await updateIssue(root, issue.key, { removeLabelIds: [label.id] });

  const comment = await createComment(root, issue.key, { body: "Done" });

  await createProject(root, "acme", { color: "red", key: "OPS", name: "O" });
  await createIssue(root, "OPS", { title: "Elsewhere" });
  await deliverDue(webhook.id);

  const bodies = receiver.requests.map(payloadOf);

  expect(bodies.map(({ event }) => event)).toEqual([
    "issue.created",
    "issue.status_changed",
    "issue.label_added",
    "issue.label_removed",
    "comment.created",
  ]);

  const named = { id: label.id, name: "Agent" };

  expect(bodies[0]).toMatchObject({ comment: null, previousStatus: null });
  expect(bodies[1]).toMatchObject({
    actor: { username: "root" },
    issue: {
      key: issue.key,
      labels: [named],
      priority: 2,
      status: { category: "unstarted", id: todo?.id, name: "Todo" },
      title: "Ship it",
      url: `http://flint.test/issue/${issue.key}`,
    },
    label: null,
    previousStatus: { id: backlog?.id, name: "Backlog" },
    project: { key: "ENG" },
    viaApi: false,
  });
  expect(bodies[2]).toMatchObject({ label: named, previousStatus: null });
  expect(bodies[3]).toMatchObject({ issue: { labels: [] }, label: named });
  expect(bodies[4]).toMatchObject({
    comment: { id: comment.id, body: "Done" },
  });

  for (const request of receiver.requests) {
    const { body, headers } = request;
    const { event, id } = payloadOf(request);

    const signature = createHmac("sha256", webhook.secret)
      .update(body)
      .digest("hex");

    expect(headers.get("x-flint-signature-256")).toBe(`sha256=${signature}`);
    expect(headers.get("x-flint-event")).toBe(event);
    expect(headers.get("x-flint-delivery")).toBe(id);
  }

  expect(await listDeliveries(root, webhook.id)).toMatchObject(
    bodies
      .map(({ event, id }) => ({
        event,
        id,
        attempts: 1,
        issueKey: issue.key,
        nextAttemptAt: null,
        result: "HTTP 202",
      }))
      .toReversed()
  );
});

test("a failed delivery repeats with the same body, a redirect is a failure, and the sixth attempt is the last", async () => {
  const root = await setup();
  await using other = receive();
  let status = 500;

  await using receiver = receive(
    () => new Response(null, { headers: { location: other.url }, status })
  );

  const webhook = await createWebhook(root, "ENG", { url: receiver.url });

  await createIssue(root, "ENG", { title: "Repeat" });
  await deliverDue(webhook.id);
  await deliverDue(webhook.id);

  const [first] = await listDeliveries(root, webhook.id);

  expect(first).toMatchObject({ attempts: 1, result: "HTTP 500" });

  const wait =
    Date.parse(first?.nextAttemptAt ?? "") - Date.parse(first?.createdAt ?? "");

  expect(wait).toBeGreaterThan(29_000);
  expect(wait).toBeLessThan(40_000);

  status = 302;

  for (let attempt = 2; attempt <= 7; attempt += 1) {
    // oxlint-disable-next-line no-await-in-loop -- The attempts of a delivery follow each other.
    await retryNow(webhook.id);
  }

  expect(await listDeliveries(root, webhook.id)).toMatchObject([
    { attempts: 6, deliveredAt: null, nextAttemptAt: null, result: "HTTP 302" },
  ]);
  expect(receiver.requests).toHaveLength(6);
  expect(new Set(receiver.requests.map(({ body }) => body)).size).toBe(1);
  expect(other.requests).toEqual([]);
});

test("a host that turns private after the webhook was set gets no request", async () => {
  const root = await setup();
  await using receiver = receive();
  const webhook = await createWebhook(root, "ENG", { url: receiver.url });

  await createIssue(root, "ENG", { title: "Rebind" });
  config.webhookPrivateOrigins = [];
  await db`update project_webhooks set url = ${receiver.url.replace("http:", "https:")}`;
  await deliverDue(webhook.id);

  expect(await listDeliveries(root, webhook.id)).toMatchObject([
    {
      deliveredAt: null,
      result: "The host does not resolve to a public address",
    },
  ]);
  expect(receiver.requests).toEqual([]);
});

test.each(["http:", "https:"])(
  "an %s request connects only to the checked addresses, whatever its host resolves to",
  async (protocol) => {
    let connections = 0;

    using listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data: () => {},
        open: (socket) => {
          connections += 1;
          socket.end();
        },
      },
    });

    const connect = async (hostname: string, address: string) => {
      const before = connections;

      await runTest(
        post(
          {
            addresses: [{ address, family: 4 }],
            url: new URL(`${protocol}//${hostname}:${listener.port}`),
          },
          {},
          "{}"
        ).pipe(Effect.timeout("2 seconds"), Effect.ignore)
      );

      return connections - before;
    };

    expect(await connect("missing.invalid", "127.0.0.1")).toBe(1);
    expect(await connect("localhost", "127.0.0.2")).toBe(0);
  }
);

test("twenty requests run at once and the others wait for their turn", async () => {
  const root = await setup();
  let open = 0;
  let most = 0;

  await using receiver = receive(async () => {
    open += 1;
    most = Math.max(most, open);
    await Bun.sleep(50);
    open -= 1;

    return new Response(null, { status: 204 });
  });

  await createWebhook(root, "ENG", { url: receiver.url });
  await db`
    insert into project_webhooks (id, project_id, url, secret, created_by)
    select uuidv7(), project_id, url, secret, created_by
    from project_webhooks, generate_series(1, 24)
  `;
  await createIssue(root, "ENG", { title: "Fan out" });

  const webhooks = await listWebhooks(root, "ENG");

  await Promise.all(
    webhooks.map(async ({ id }) => {
      await deliverDue(id);
    })
  );

  expect(receiver.requests).toHaveLength(25);
  expect(most).toBe(20);
});

test("the background job delivers on its own, and a receiver that hangs does not hold up the others", async () => {
  const root = await setup();

  await using stuck = receive(
    async () => await Promise.withResolvers<Response>().promise
  );

  await using receiver = receive();

  await createWebhook(root, "ENG", { url: stuck.url });
  await createWebhook(root, "ENG", { url: receiver.url });
  await createIssue(root, "ENG", { title: "First" });
  await createIssue(root, "ENG", { title: "Second" });

  await runTest(
    Effect.gen(function* () {
      yield* Layer.build(WebhookDeliveriesLayer);
      yield* Effect.sleep("10 millis").pipe(
        Effect.repeat({
          until: () =>
            receiver.requests.length === 2 && stuck.requests.length > 0,
        }),
        Effect.timeout("5 seconds")
      );
    }).pipe(Effect.scoped)
  );

  expect(stuck.requests).toHaveLength(1);
});

test("the log goes after a week, with its issue and with its webhook", async () => {
  const root = await setup();
  const url = "https://1.1.1.1/hook";
  const webhook = await createWebhook(root, "ENG", { url });
  const old = await createIssue(root, "ENG", { title: "Old" });
  const purged = await createIssue(root, "ENG", { title: "Purged" });

  await createIssue(root, "ENG", { title: "Kept" });
  await db`update project_webhook_deliveries set created_at = now() - interval '8 days' where issue_id = ${old.id}`;
  await db`delete from issues where id = ${purged.id}`;
  await purgeDeliveries();

  expect(await listDeliveries(root, webhook.id)).toMatchObject([
    { attempts: 0, issueKey: "ENG-3", result: null },
  ]);

  await deleteWebhook(root, webhook.id);

  expect(await db`select 1 from project_webhook_deliveries`).toEqual([]);
});

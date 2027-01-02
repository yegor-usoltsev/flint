import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { QueryClient } from "@tanstack/react-query";
import type { InfiniteData } from "@tanstack/react-query";
import { Effect, Schema } from "effect";

import { toast } from "~/components/ui/toast";
import type { Issue, IssueSummary } from "~/lib/api-types";
import { noRelations } from "~/lib/relations";
import {
  findCachedIssue,
  hasPendingIssueWrites,
  writeIssue,
  writeIssues,
} from "~/lib/use-update-issue";

import { parse } from "../../test/schema";

const todo = "01a10000-0000-7000-8000-000000000001";
const doing = "01a10000-0000-7000-8000-000000000002";
const done = "01a10000-0000-7000-8000-000000000003";
const theirs = "01a10000-0000-7000-8000-000000000004";
const ops = "01a10000-0000-7000-8000-000000000005";
const bug = "01a10000-0000-7000-8000-000000000006";

const issue = (id: string, statusId: string): Issue => ({
  id,
  statusId,
  assigneeId: null,
  blocked: false,
  canceledAt: null,
  checklistDone: 0,
  checklistTotal: 0,
  ciState: null,
  completedAt: null,
  createdAt: "2026-01-01T00:00:00Z",
  creatorId: "u",
  deletedAt: null,
  description: "",
  key: `ENG-${id}`,
  labelIds: [],
  links: [],
  relations: noRelations,
  number: 1,
  priority: 0,
  projectId: "p",
  pullRequestState: null,
  sortKey: "a0",
  title: id,
  updatedAt: "2026-01-01T00:00:00Z",
  version: 1,
});

const summaryOf = ({
  deletedAt: _deletedAt,
  description: _description,
  links: _links,
  relations: _relations,
  ...summary
}: Issue): IssueSummary => summary;

const BodySchema = Schema.Struct({
  statusId: Schema.optional(Schema.String),
  version: Schema.optional(Schema.Number),
});

const bodyOf = async (init?: RequestInit) =>
  parse(BodySchema, await new Response(init?.body).json());

const urlOf = (input: RequestInfo | URL) =>
  input instanceof Request ? input.url : input.toString();

const deferred = () => {
  const { promise, resolve } = Promise.withResolvers<Response>();

  return { promise, resolve };
};

const settle = async () => {
  while (hasPendingIssueWrites()) {
    // oxlint-disable-next-line no-await-in-loop -- Polls until the queue drains.
    await Bun.sleep(1);
  }
};

const setup = (issues: Issue[]) => {
  const queryClient = new QueryClient();

  queryClient.setQueryData(["issues", "p"], issues);

  const statuses = () =>
    Object.fromEntries(
      (queryClient.getQueryData<IssueSummary[]>(["issues", "p"]) ?? []).map(
        (item) => [item.id, item.statusId]
      )
    );

  return { queryClient, statuses };
};

afterEach(() => {
  spyOn(globalThis, "fetch").mockRestore();
  spyOn(toast, "add").mockRestore();
});

test("queued writes keep the account captured for each draft", async () => {
  const item = issue("owner", todo);
  const { queryClient } = setup([item]);
  const first = deferred();
  const users: (string | null)[] = [];

  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        users.push(new Headers(init?.headers).get("X-Flint-User"));

        return users.length === 1
          ? await first.promise
          : Response.json({ ...item, version: users.length + 1 });
      },
      { preconnect: fetch.preconnect }
    )
  );

  writeIssue(queryClient, item, { priority: 2 });
  writeIssue(
    queryClient,
    item,
    { title: "Alice's text" },
    { expectedUser: "alice" }
  );
  writeIssue(queryClient, item, { statusId: done }, { expectedUser: "bob" });
  first.resolve(Response.json({ ...item, version: 2 }));
  await settle();

  expect(users).toEqual([null, "alice", "bob"]);
});

describe("issue writes", () => {
  test("a relation change reaches the server and never the cached rows", async () => {
    const a = issue("1", todo);
    const { queryClient } = setup([a]);
    const answer = deferred();
    const sent: (string | undefined)[] = [];
    const detailKey = ["issues", a.projectId, "detail", a.key];

    const relations = {
      ...noRelations,
      blockedBy: [
        {
          id: doing,
          key: "ENG-9",
          projectId: a.projectId,
          status: { category: "unstarted", color: "gray", name: "Todo" },
          title: "Blocker",
        },
      ],
    };

    queryClient.setQueryData(detailKey, a);

    queryClient.setQueryData(["issues", "workspace", "acme"], [summaryOf(a)]);

    const rows = () =>
      queryClient.getQueryData<IssueSummary[]>(["issues", "workspace", "acme"]);

    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (_input: RequestInfo | URL, init?: RequestInit) => {
          sent.push(await new Response(init?.body).text());

          return await answer.promise;
        },
        { preconnect: fetch.preconnect }
      )
    );

    writeIssue(queryClient, a, { addBlockedByIds: [doing], parentId: null });
    expect(rows()).toEqual([summaryOf(a)]);
    expect(queryClient.getQueryData<Issue>(detailKey)).toEqual(a);
    answer.resolve(
      Response.json({ ...a, relations, blocked: true, version: 2 })
    );
    await settle();
    expect(queryClient.getQueryData<Issue>(detailKey)).toMatchObject({
      relations,
      blocked: true,
    });

    expect(sent).toEqual([
      JSON.stringify({ addBlockedByIds: [doing], parentId: null }),
    ]);
    expect(rows()).toEqual([{ ...summaryOf(a), blocked: true, version: 2 }]);
  });

  test("a failed write rolls back only its own issue", async () => {
    const a = { ...issue("1", todo), assigneeId: "u" };
    const b = issue("2", todo);
    const { queryClient, statuses } = setup([a, b]);
    const assignedKey = ["issues", "workspace", "acme", "mine", "u"];

    queryClient.setQueryData(assignedKey, [a]);

    const answers = new Map([
      ["1", deferred()],
      ["2", deferred()],
    ]);

    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: RequestInfo | URL) =>
          await (answers.get(urlOf(input).split("-").at(-1) ?? "")?.promise ??
            Promise.reject(new Error("unexpected"))),
        { preconnect: fetch.preconnect }
      )
    );

    writeIssue(queryClient, a, { statusId: doing });
    writeIssue(queryClient, b, { statusId: done });
    expect(queryClient.getQueryData(assignedKey)).toMatchObject([
      { id: a.id, statusId: doing },
    ]);
    answers
      .get("2")
      ?.resolve(Response.json({ ...b, statusId: done, version: 2 }));
    await Bun.sleep(1);
    answers.get("1")?.resolve(
      Response.json(
        { error: { code: "internal", message: "boom" } },
        {
          status: 500,
        }
      )
    );
    await settle();

    expect(statuses()).toEqual({ "1": todo, "2": done });
    expect(queryClient.getQueryData(assignedKey)).toMatchObject([
      { id: a.id, statusId: todo },
    ]);
  });

  test("writes to one issue reach the server in order", async () => {
    const a = issue("1", todo);
    const { queryClient, statuses } = setup([a]);
    const sent: string[] = [];
    let version = 1;

    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (_input: RequestInfo | URL, init?: RequestInit) => {
          const { statusId = "" } = await bodyOf(init);

          sent.push(statusId);
          await Bun.sleep(statusId === doing ? 20 : 1);
          version += 1;

          return Response.json({ ...a, statusId, version });
        },
        { preconnect: fetch.preconnect }
      )
    );

    writeIssue(queryClient, a, { statusId: doing });
    writeIssue(queryClient, a, { statusId: done });

    expect(statuses()).toEqual({ "1": done });
    await Bun.sleep(5);
    expect(statuses()).toEqual({ "1": done });
    await settle();

    expect(sent).toEqual([doing, done]);
    expect(statuses()).toEqual({ "1": done });
  });

  test("a version conflict on untouched fields retries on the new version", async () => {
    const a = { ...issue("1", todo), description: "old" };
    const { queryClient } = setup([a]);
    const versions: unknown[] = [];

    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (_input: RequestInfo | URL, init?: RequestInit) => {
          const body = await bodyOf(init);

          versions.push(body.version);

          return await Promise.resolve(
            body.version === 1
              ? Response.json(
                  {
                    error: {
                      code: "conflict",
                      current: { ...a, statusId: doing, version: 2 },
                      message: "stale",
                    },
                  },
                  { status: 409 }
                )
              : Response.json({ ...a, description: "new", version: 3 })
          );
        },
        { preconnect: fetch.preconnect }
      )
    );

    let conflict: Issue | undefined;

    writeIssue(
      queryClient,
      a,
      { description: "new" },
      {
        expect: { description: "old" },
        onConflict: (current) => {
          conflict = current;
        },
      }
    );
    await settle();

    expect(versions).toEqual([1, 2]);
    expect(conflict).toBeUndefined();
  });

  test("a draft based on an older description conflicts without a request", async () => {
    const a = { ...issue("1", todo), description: "theirs", version: 3 };
    const { queryClient } = setup([a]);
    const fetches = spyOn(globalThis, "fetch");
    let conflict: Issue | undefined;

    writeIssue(
      queryClient,
      a,
      { description: "mine" },
      {
        expect: { description: "original" },
        onConflict: (current) => {
          conflict = current;
        },
      }
    );
    await settle();

    expect(fetches).not.toHaveBeenCalled();
    expect(conflict?.description).toBe("theirs");
  });

  test("text edits to two fields behind a pending write are both acknowledged", async () => {
    const a = { ...issue("1", todo), description: "old" };
    const { queryClient } = setup([a]);
    const first = deferred();
    let version = 1;

    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (_input: RequestInfo | URL, init?: RequestInit) => {
          const patch = parse(
            Schema.Record(Schema.String, Schema.Unknown),
            await new Response(init?.body).json()
          );

          if (version === 1) {
            await first.promise;
          }

          version += 1;

          return Response.json({ ...a, ...patch, version });
        },
        { preconnect: fetch.preconnect }
      )
    );

    const saved: string[] = [];

    writeIssue(queryClient, a, { statusId: doing });
    writeIssue(
      queryClient,
      a,
      { title: "new title" },
      {
        expect: { title: a.title },
        onSaved: (current) => {
          saved.push(current.title);
        },
      }
    );
    writeIssue(
      queryClient,
      a,
      { description: "new" },
      {
        expect: { description: "old" },
        onSaved: (current) => {
          saved.push(current.description);
        },
      }
    );
    first.resolve(Response.json({ ...a, statusId: doing, version: 2 }));
    await settle();

    expect(saved).toEqual(["new title", "new"]);
  });

  test("typing behind a pending write sends the latest text once and updates every cached list", async () => {
    const a = { ...issue("1", todo), description: "old" };
    const { queryClient } = setup([a]);
    const summary = summaryOf(a);
    const pagedKey = ["issues", "p", "paged"];
    const first = deferred();
    const bodies: unknown[] = [];

    queryClient.setQueryData<InfiniteData<IssueSummary[]>>(pagedKey, {
      pageParams: [0],
      pages: [[summary]],
    });

    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (_input: RequestInfo | URL, init?: RequestInit) => {
          const patch = parse(
            Schema.Record(Schema.String, Schema.Unknown),
            await new Response(init?.body).json()
          );

          bodies.push(patch);

          if (bodies.length === 1) {
            return await first.promise;
          }

          return Response.json({ ...a, ...patch, version: bodies.length + 1 });
        },
        { preconnect: fetch.preconnect }
      )
    );

    writeIssue(queryClient, a, { statusId: doing });
    writeIssue(
      queryClient,
      a,
      { description: "- [x] a" },
      { expect: { description: "old" } }
    );
    writeIssue(
      queryClient,
      a,
      { description: "- [x] a\n- [ ] b" },
      { expect: { description: "- [x] a" } }
    );

    const paged =
      queryClient.getQueryData<InfiniteData<IssueSummary[]>>(pagedKey);

    expect(paged?.pages[0]?.[0]).toEqual({
      ...summary,
      checklistDone: 1,
      checklistTotal: 2,
      statusId: doing,
    });
    expect(findCachedIssue(queryClient, "p", a.key)).toMatchObject({
      description: "- [x] a\n- [ ] b",
      statusId: doing,
    });

    first.resolve(Response.json({ ...a, statusId: doing, version: 2 }));
    await settle();

    expect(bodies).toEqual([
      { statusId: doing },
      { description: "- [x] a\n- [ ] b", version: 2 },
    ]);
  });

  test("bulk writes run four at a time and report failures in one toast", async () => {
    const issues = ["1", "2", "3", "4", "5", "6"].map((id) => issue(id, todo));

    const { queryClient, statuses } = setup(issues);
    const toasts: Parameters<typeof toast.add>[0][] = [];
    let running = 0;
    let peak = 0;

    spyOn(toast, "add").mockImplementation((options) => {
      toasts.push(options);

      return "toast";
    });

    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const id = urlOf(input).split("-").at(-1) ?? "";
          const { statusId = "" } = await bodyOf(init);

          running += 1;
          peak = Math.max(peak, running);
          await Bun.sleep(2);
          running -= 1;

          return ["2", "5"].includes(id)
            ? Response.json(
                { error: { code: "internal", message: "boom" } },
                { status: 500 }
              )
            : Response.json({ ...issue(id, statusId), version: 2 });
        },
        { preconnect: fetch.preconnect }
      )
    );

    writeIssues(
      queryClient,
      issues.map((item) => ({ issue: item, patch: { statusId: done } }))
    );
    await settle();

    expect(peak).toBe(4);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.title).toBe("Could not update 2 issues");
    expect(statuses()).toEqual({
      "1": done,
      "2": todo,
      "3": done,
      "4": done,
      "5": todo,
      "6": done,
    });
  });

  test("label changes send deltas and keep a label someone else added", async () => {
    const a = issue("1", todo);
    const { queryClient } = setup([a]);
    const bodies: unknown[] = [];
    let labelIds = [theirs];
    let version = 1;

    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (_input: RequestInfo | URL, init?: RequestInit) => {
          const body = parse(
            Schema.Struct({
              addLabelIds: Schema.Array(Schema.String).pipe(
                Schema.withDecodingDefaultKey(Effect.succeed([]))
              ),
              removeLabelIds: Schema.Array(Schema.String).pipe(
                Schema.withDecodingDefaultKey(Effect.succeed([]))
              ),
            }),
            await new Response(init?.body).json()
          );

          bodies.push(body);
          await Bun.sleep(5);
          labelIds = [
            ...labelIds.filter((id) => !body.removeLabelIds.includes(id)),
            ...body.addLabelIds,
          ];
          version += 1;

          return Response.json({ ...a, labelIds, version });
        },
        { preconnect: fetch.preconnect }
      )
    );

    writeIssue(queryClient, a, { addLabelIds: [ops] });
    writeIssue(queryClient, a, { addLabelIds: [bug] });

    const labels = () =>
      queryClient.getQueryData<IssueSummary[]>(["issues", "p"])?.[0]?.labelIds;

    expect(labels()).toEqual([ops, bug]);
    await settle();

    expect(bodies).toEqual([
      { addLabelIds: [ops], removeLabelIds: [] },
      { addLabelIds: [bug], removeLabelIds: [] },
    ]);
    expect(labels()).toEqual([theirs, ops, bug]);
  });
});

test("writes update the workspace-wide issue lists too", async () => {
  const a = issue("1", done);
  const { queryClient } = setup([]);
  const workspaceKey = ["issues", "workspace", "acme", "closed", "mine"];

  queryClient.setQueryData<InfiniteData<IssueSummary[]>>(workspaceKey, {
    pageParams: [0],
    pages: [[summaryOf(a)]],
  });

  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () =>
        await Promise.resolve(
          Response.json({ ...a, statusId: todo, version: 2 })
        ),
      { preconnect: fetch.preconnect }
    )
  );

  writeIssue(queryClient, a, { statusId: todo });

  const workspaceIssue = () =>
    queryClient.getQueryData<InfiniteData<IssueSummary[]>>(workspaceKey)
      ?.pages[0]?.[0];

  expect(workspaceIssue()?.statusId).toBe(todo);
  expect(findCachedIssue(queryClient, "p", a.key)?.statusId).toBe(todo);

  await settle();

  expect(workspaceIssue()).toMatchObject({ statusId: todo, version: 2 });
});

import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";

import type { UpdateIssue } from "~/contract/issues";

import { db } from "../../../test/db";
import {
  createUser,
  resetDatabase,
  sendApi,
  sessionCookieFor,
  stubGiteaUsers,
} from "../../../test/helpers";
import {
  createIssue,
  createProject,
  createWorkspace,
  deleteIssue,
  getIssue,
  listIssueEvents,
  purgeIssue,
  restoreIssue,
  updateIssue,
} from "../../../test/promises";
import { hub } from "../../../test/runtime";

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
  await createWorkspace(root, { name: "Globex", slug: "globex" });

  const { statuses } = await createProject(root, "acme", {
    color: "blue",
    key: "API",
    name: "Server",
  });

  await createProject(root, "acme", { color: "red", key: "APP", name: "App" });
  await createProject(root, "globex", { color: "red", key: "GLX", name: "G" });

  return {
    root,
    create: async (title: string, project = "API") =>
      await createIssue(root, project, { title }),
    list: async (query: string, scope = "workspaces/acme/issues") => {
      const { body } = await sendApi(
        await sessionCookieFor(root.userId),
        "GET",
        `/api/v1/${scope}?${query}`
      );

      return body;
    },
    status: (name: string) =>
      statuses.find((status) => status.name === name)?.id ?? "",
    update: async (key: string, changes: UpdateIssue) =>
      await updateIssue(root, key, changes),
  };
};

const cycle = { code: "invalid_request" };

test("relations show on both issues, across the projects of a workspace", async () => {
  const { create, root, update } = await setup();
  const feature = await create("Feature");
  const server = await create("Server part");
  const app = await create("App part", "APP");

  await update(server.key, { parentId: feature.id });

  const changed = await update(app.key, {
    addBlockedByIds: [server.id],
    parentId: feature.id,
  });

  expect(changed).toMatchObject({
    blocked: true,
    relations: {
      blockedBy: [
        {
          id: server.id,
          key: "API-2",
          projectId: server.projectId,
          status: { category: "backlog", color: "gray", name: "Backlog" },
          title: "Server part",
        },
      ],
      blocks: [],
      children: [],
      parent: { key: "API-1" },
    },
    version: 2,
  });
  expect(await getIssue(root, feature.key)).toMatchObject({
    blocked: false,
    relations: {
      children: [{ key: "API-2" }, { key: "APP-1" }],
      parent: null,
    },
  });
  expect(await getIssue(root, server.key)).toMatchObject({
    blocked: false,
    relations: { blockedBy: [], blocks: [{ key: "APP-1" }] },
  });

  expect(
    await update(app.key, {
      parentId: null,
      removeBlockedByIds: [server.id],
    })
  ).toMatchObject({
    blocked: false,
    relations: { blockedBy: [], parent: null },
  });
});

test("an issue is blocked while it is open and one of its blockers is", async () => {
  const { create, list, root, status, update } = await setup();
  const first = await create("Contract");
  const second = await create("Design");
  const waiting = await create("Server part");

  await update(waiting.key, { addBlockedByIds: [first.id, second.id] });

  const isBlocked = async () => {
    const { blocked } = await getIssue(root, waiting.key);

    return blocked;
  };

  expect(await list("blocked=true")).toMatchObject([{ key: waiting.key }]);
  expect(await list("blocked=false")).toHaveLength(2);
  expect(await list("blocked=true", "projects/API/issue-counts")).toMatchObject(
    [{ count: 1 }]
  );

  await update(first.key, { statusId: status("Done") });
  expect(await isBlocked()).toBe(true);
  await update(second.key, { statusId: status("Canceled") });
  expect(await isBlocked()).toBe(false);
  expect(await list("blocked=true")).toEqual([]);
  await update(second.key, { statusId: status("Todo") });
  expect(await isBlocked()).toBe(true);
  await update(waiting.key, { statusId: status("Done") });
  expect(await isBlocked()).toBe(false);
});

test("an issue in the trash neither blocks nor shows, and its relations come back with it", async () => {
  const { create, root, update } = await setup();
  const blocker = await create("Contract");
  const parent = await create("Feature");
  const waiting = await create("Server part");

  await update(waiting.key, {
    addBlockedByIds: [blocker.id],
    parentId: parent.id,
  });
  await deleteIssue(root, blocker.key);
  await deleteIssue(root, parent.key);

  const hidden = {
    blocked: false,
    relations: { blockedBy: [], parent: null },
  };

  expect(await getIssue(root, waiting.key)).toMatchObject(hidden);
  await restoreIssue(root, blocker.key);
  await restoreIssue(root, parent.key);
  expect(await getIssue(root, waiting.key)).toMatchObject({
    blocked: true,
    relations: {
      blockedBy: [{ key: blocker.key }],
      parent: { key: parent.key },
    },
  });
  await deleteIssue(root, blocker.key);
  await deleteIssue(root, parent.key);
  await purgeIssue(root, blocker.key);
  await purgeIssue(root, parent.key);
  expect(await getIssue(root, waiting.key)).toMatchObject(hidden);
});

test("a cycle is refused and changes nothing", async () => {
  const { create, root, update } = await setup();
  const a = await create("A");
  const b = await create("B");
  const c = await create("C");

  await update(b.key, { addBlockedByIds: [a.id], parentId: a.id });
  await update(c.key, { addBlockedByIds: [b.id], parentId: b.id });

  for (const changes of [
    { addBlockedByIds: [a.id] },
    { addBlockedByIds: [b.id] },
    { addBlockedByIds: [c.id], title: "Renamed" },
    { parentId: a.id },
    { parentId: b.id },
    { parentId: c.id },
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- Each refusal is checked against the same state.
    await expect(update(a.key, changes)).rejects.toMatchObject(cycle);
  }

  expect(await getIssue(root, a.key)).toMatchObject({
    relations: { blockedBy: [], parent: null },
    title: "A",
    version: 1,
  });
});

test("of two writes that would close a cycle together, one is refused", async () => {
  const { create, update } = await setup();
  const a = await create("A");
  const b = await create("B");

  const results = await Promise.allSettled([
    update(a.key, { addBlockedByIds: [b.id] }),
    update(b.key, { addBlockedByIds: [a.id] }),
  ]);

  expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(
    1
  );

  const refused = results.find(({ status }) => status === "rejected");

  expect(refused).toMatchObject({ reason: cycle });
  expect(await db`select 1 from issue_blockers`).toHaveLength(1);
});

test("related issues come from the same workspace and are not in the trash", async () => {
  const { create, root, update } = await setup();
  const issue = await create("Here");
  const foreign = await create("Elsewhere", "GLX");
  const trashed = await create("Gone");

  await deleteIssue(root, trashed.key);

  for (const { id } of [foreign, trashed]) {
    for (const changes of [{ addBlockedByIds: [id] }, { parentId: id }]) {
      // oxlint-disable-next-line no-await-in-loop -- Each refusal is checked against the same state.
      await expect(update(issue.key, changes)).rejects.toMatchObject({
        message: "Related issue not found in this workspace",
      });
    }
  }
});

test("an issue can be created with its relations", async () => {
  const { create, root } = await setup();
  const parent = await create("Feature");
  const blocker = await create("Contract");

  const created = await createIssue(root, "APP", {
    blockedByIds: [blocker.id],
    parentId: parent.id,
    title: "App part",
  });

  expect(created).toMatchObject({
    blocked: true,
    relations: {
      blockedBy: [{ key: blocker.key }],
      parent: { key: parent.key },
    },
  });
});

test("the history of the changed issue names the other one by key", async () => {
  const { create, root, update } = await setup();
  const first = await create("First");
  const second = await create("Second");
  const issue = await create("Issue");

  await update(issue.key, { addBlockedByIds: [first.id], parentId: first.id });
  await update(issue.key, { addBlockedByIds: [first.id], parentId: first.id });
  await update(issue.key, {
    parentId: second.id,
    removeBlockedByIds: [first.id],
  });

  const events = await listIssueEvents(root, issue.key);

  expect(
    events.map(({ fromValue, kind, toValue }) => [kind, fromValue, toValue])
  ).toEqual([
    ["created", null, null],
    ["blocker_added", null, first.key],
    ["parent", null, first.key],
    ["blocker_removed", first.key, null],
    ["parent", first.key, second.key],
  ]);
  expect(await listIssueEvents(root, first.key)).toHaveLength(1);
});

test("a change that related issues show is announced for each of them", async () => {
  const { create, root, status, update } = await setup();
  const parent = await create("Feature");
  const blocker = await create("Contract");
  const waiting = await create("Server part");

  await update(blocker.key, { parentId: parent.id });
  await update(waiting.key, { addBlockedByIds: [blocker.id] });

  const publish = spyOn(hub, "publish");

  const announced = () =>
    publish.mock.calls
      .splice(0)
      .flatMap(([, { actorId, fields, issue }]) =>
        actorId === undefined ? [[issue?.key, issue?.blocked, fields]] : []
      );

  await update(blocker.key, { priority: 1 });
  expect(announced()).toEqual([]);

  await update(blocker.key, { statusId: status("Done") });

  const related = announced();

  expect(related).toHaveLength(2);
  expect(related).toContainEqual([parent.key, false, ["relations"]]);
  expect(related).toContainEqual([waiting.key, false, ["relations"]]);

  await update(blocker.key, { statusId: status("Todo") });
  expect(announced()).toContainEqual([waiting.key, true, ["relations"]]);

  await update(waiting.key, { removeBlockedByIds: [blocker.id] });
  expect(announced()).toEqual([[blocker.key, false, ["relations"]]]);

  await update(waiting.key, { addBlockedByIds: [blocker.id] });
  announced();
  await deleteIssue(root, blocker.key);

  const deleted = announced();

  expect(deleted).toContainEqual([parent.key, false, ["relations"]]);
  expect(deleted).toContainEqual([waiting.key, false, ["relations"]]);
});

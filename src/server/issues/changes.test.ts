import { expect, test } from "bun:test";

import {
  changedColumns,
  changedFields,
  changeEvents,
  closedDates,
} from "~/server/issues/changes";
import type { IssueRow, Next } from "~/server/issues/changes";

const row: IssueRow = {
  assigneeId: null,
  deletedAt: null,
  description: "",
  labelIds: ["a", "b"],
  priority: 0,
  sortKey: "a0",
  statusId: "todo",
  title: "Title",
  version: 1,
};

const same: Next = {
  assigneeId: row.assigneeId,
  description: row.description,
  labelIds: ["b", "a"],
  priority: row.priority,
  sortKey: row.sortKey,
  statusId: row.statusId,
  title: row.title,
};

test("closedDates stamps only the date of the closing category", () => {
  const completed = closedDates("completed");
  const canceled = closedDates("canceled");

  expect(completed.completed_at).toBeInstanceOf(Date);
  expect(completed.canceled_at).toBeNull();
  expect(canceled.canceled_at).toBeInstanceOf(Date);
  expect(canceled.completed_at).toBeNull();
  expect(closedDates("started")).toEqual({
    canceled_at: null,
    completed_at: null,
  });
});

test("an unchanged issue yields no events, fields or columns", () => {
  expect(changeEvents(row, same)).toEqual([]);
  expect(changedFields(row, same)).toEqual([]);
  expect(changedColumns(row, same, null)).toEqual({});
});

test("changeEvents records each field change and label difference", () => {
  expect(
    changeEvents(row, {
      ...same,
      assigneeId: "u1",
      description: "changed",
      labelIds: ["b", "c"],
      priority: 2,
      statusId: "done",
      title: "New",
    })
  ).toEqual([
    { from: "Title", kind: "title", to: "New" },
    { from: 0, kind: "priority", to: 2 },
    { from: "todo", kind: "status", to: "done" },
    { from: null, kind: "assignee", to: "u1" },
    { kind: "label_added", to: "c" },
    { from: "a", kind: "label_removed" },
  ]);
});

test("changedFields names labels and description but not the sort key", () => {
  expect(
    changedFields(row, {
      ...same,
      description: "changed",
      labelIds: ["a"],
      sortKey: "a1",
    })
  ).toEqual(["labels", "description"]);
});

test("changedColumns recounts the checklist and stamps a new status", () => {
  const { completed_at: completedAt, ...columns } = changedColumns(
    row,
    {
      ...same,
      description: "- [x] one\n- [ ] two",
      sortKey: "a1",
      statusId: "done",
    },
    { category: "completed", id: "done" }
  );

  expect(completedAt).toBeInstanceOf(Date);
  expect(columns).toEqual({
    canceled_at: null,
    checklist_done: 1,
    checklist_total: 2,
    description_md: "- [x] one\n- [ ] two",
    sort_key: "a1",
    status_id: "done",
  });
});

import type { Issue, IssueField, IssueSummary } from "~/contract/issues";
import type { StatusCategory } from "~/contract/schemas";
import { countChecklist } from "~/lib/checklist";
import type { EventInput } from "~/server/issues/events";

export interface IssueRow {
  assigneeId: string | null;
  deletedAt: Date | null;
  description: string;
  labelIds: string[];
  priority: number;
  sortKey: string;
  statusId: string;
  title: string;
  version: number;
}

export type Next = Omit<IssueRow, "deletedAt" | "version">;

export const closedDates = (category: StatusCategory) => ({
  canceled_at: category === "canceled" ? new Date() : null,
  completed_at: category === "completed" ? new Date() : null,
});

export const summaryOf = ({
  deletedAt: _deletedAt,
  description: _description,
  links: _links,
  relations: _relations,
  ...summary
}: Issue): IssueSummary => summary;

export const changeEvents = (row: IssueRow, next: Next) => {
  const events: EventInput[] = [];

  for (const kind of ["title", "priority"] as const) {
    if (row[kind] !== next[kind]) {
      events.push({ kind, from: row[kind], to: next[kind] });
    }
  }

  if (row.statusId !== next.statusId) {
    events.push({ from: row.statusId, kind: "status", to: next.statusId });
  }

  if (row.assigneeId !== next.assigneeId) {
    events.push({
      from: row.assigneeId,
      kind: "assignee",
      to: next.assigneeId,
    });
  }

  const before = new Set(row.labelIds);
  const after = new Set(next.labelIds);

  for (const labelId of after.difference(before)) {
    events.push({ kind: "label_added", to: labelId });
  }

  for (const labelId of before.difference(after)) {
    events.push({ from: labelId, kind: "label_removed" });
  }

  return events;
};

export const changedFields = (row: IssueRow, next: Next): IssueField[] => [
  ...(row.title === next.title ? [] : (["title"] as const)),
  ...(row.priority === next.priority ? [] : (["priority"] as const)),
  ...(row.statusId === next.statusId ? [] : (["status"] as const)),
  ...(row.assigneeId === next.assigneeId ? [] : (["assignee"] as const)),
  ...(new Set(row.labelIds).symmetricDifference(new Set(next.labelIds)).size ===
  0
    ? []
    : (["labels"] as const)),
  ...(row.description === next.description ? [] : (["description"] as const)),
];

interface IssueColumns {
  assignee_id: string | null;
  canceled_at: Date | null;
  checklist_done: number;
  checklist_total: number;
  completed_at: Date | null;
  description_md: string;
  priority: number;
  sort_key: string;
  status_id: string;
  title: string;
}

export const changedColumns = (
  row: IssueRow,
  next: Next,
  status: { category: StatusCategory; id: string } | null
) => {
  const columns: Partial<IssueColumns> = {};

  if (row.title !== next.title) {
    columns.title = next.title;
  }

  if (row.description !== next.description) {
    const checklist = countChecklist(next.description);

    columns.description_md = next.description;
    columns.checklist_done = checklist.done;
    columns.checklist_total = checklist.total;
  }

  if (status !== null) {
    Object.assign(columns, closedDates(status.category));
    columns.status_id = status.id;
  }

  if (row.priority !== next.priority) {
    columns.priority = next.priority;
  }

  if (row.assigneeId !== next.assigneeId) {
    columns.assignee_id = next.assigneeId;
  }

  if (row.sortKey !== next.sortKey) {
    columns.sort_key = next.sortKey;
  }

  return columns;
};

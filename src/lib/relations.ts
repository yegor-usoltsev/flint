import type { IssueRelations, RelatedIssue } from "~/lib/api-types";
import { isClosedStatus } from "~/lib/issue-view";

export type RelationKind = keyof IssueRelations;

export const noRelations: IssueRelations = {
  blockedBy: [],
  blocks: [],
  children: [],
  parent: null,
};

export const relatedIssues = (relations: IssueRelations, kind: RelationKind) =>
  [relations[kind] ?? []].flat();

const openOf = (issues: RelatedIssue[]) =>
  issues.filter(({ status }) => !isClosedStatus(status));

export const childProgress = ({ children }: IssueRelations) =>
  `${children.length - openOf(children).length}/${children.length}`;

const named = (label: string, issues: RelatedIssue[]) => {
  const [first] = issues;

  if (first === undefined) {
    return [];
  }

  const what = issues.length === 1 ? first.key : `${issues.length} issues`;

  return [`${label} ${what}`];
};

const blockerSummary = ({ blockedBy }: IssueRelations) => {
  const open = openOf(blockedBy);

  return blockedBy.length > 0 && open.length === 0
    ? ["No open blockers"]
    : named("Blocked by", open);
};

export const relationsSummary = (relations: IssueRelations) =>
  [
    ...blockerSummary(relations),
    ...named("Blocks", relations.blocks),
    ...named("Part of", relatedIssues(relations, "parent")),
    ...(relations.children.length === 0
      ? []
      : [`Sub-issues ${childProgress(relations)}`]),
  ].join(" · ");

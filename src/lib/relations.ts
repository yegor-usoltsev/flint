import type { IssueRelations } from "~/lib/api-types";

export type RelationKind = keyof IssueRelations;

export const noRelations: IssueRelations = {
  blockedBy: [],
  blocks: [],
  children: [],
  parent: null,
};

export const relatedIssues = (relations: IssueRelations, kind: RelationKind) =>
  [relations[kind] ?? []].flat();

export const childProgress = ({ children }: IssueRelations) => {
  const closed = children.filter(({ status }) =>
    ["canceled", "completed"].includes(status.category)
  );

  return `${closed.length}/${children.length}`;
};

const named = (label: string, issues: { key: string }[]) => {
  const [first] = issues;

  if (first === undefined) {
    return [];
  }

  const what = issues.length === 1 ? first.key : `${issues.length} issues`;

  return [`${label} ${what}`];
};

export const relationsSummary = (relations: IssueRelations) =>
  [
    ...named("Blocked by", relations.blockedBy),
    ...named("Blocks", relations.blocks),
    ...named("Part of", relatedIssues(relations, "parent")),
    ...(relations.children.length === 0
      ? []
      : [`Sub-issues ${childProgress(relations)}`]),
  ].join(" · ");

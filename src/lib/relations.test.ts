import { expect, test } from "bun:test";

import type { RelatedIssue, StatusCategory } from "~/lib/api-types";
import { noRelations, relationsSummary } from "~/lib/relations";

const related = (
  key: string,
  category: StatusCategory = "unstarted"
): RelatedIssue => ({
  key,
  id: key,
  projectId: "p",
  status: { category, color: "gray", name: category },
  title: key,
});

test("the summary names a single issue, counts several and leaves out closed blockers", () => {
  expect(relationsSummary(noRelations)).toBe("");
  expect(
    relationsSummary({
      blockedBy: [related("ENG-1"), related("ENG-8", "completed")],
      blocks: [related("ENG-2"), related("ENG-3")],
      children: [
        related("ENG-4", "completed"),
        related("ENG-5", "canceled"),
        related("ENG-6"),
      ],
      parent: related("ENG-7"),
    })
  ).toBe("Blocked by ENG-1 · Blocks 2 issues · Part of ENG-7 · Sub-issues 2/3");
  expect(
    relationsSummary({
      ...noRelations,
      blockedBy: [related("ENG-1", "canceled")],
    })
  ).toBe("No open blockers");
});

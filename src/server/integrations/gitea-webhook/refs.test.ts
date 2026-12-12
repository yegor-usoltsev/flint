import { expect, test } from "bun:test";

import {
  branchUrl,
  issueKeyMatcher,
  ownerStripper,
  pullRequestState,
} from "~/server/integrations/gitea-webhook/refs";

test("issueKeyMatcher finds keys of known projects in any case, normalizing the number", () => {
  const match = issueKeyMatcher(["ENG", "OPS"]);

  expect(match("Fixes eng-12 and OPS-007, not DOC-1")).toEqual([
    "ENG-12",
    "OPS-7",
  ]);
  expect(match("feature/ENG-3-login")).toEqual(["ENG-3"]);
});

test("issueKeyMatcher ignores keys glued to letters or digits", () => {
  const match = issueKeyMatcher(["ENG"]);

  expect(match("xENG-1 ENG-1x 1ENG-2 ENG-1234567890")).toEqual([]);
});

test("issueKeyMatcher without projects matches nothing", () => {
  expect(issueKeyMatcher([])("ENG-1")).toEqual([]);
});

test("ownerStripper drops a leading known username from a ref", () => {
  const strip = ownerStripper(new Set(["alice"]));

  expect(strip("Alice/ENG-1-fix")).toBe("ENG-1-fix");
  expect(strip("bob/ENG-1-fix")).toBe("bob/ENG-1-fix");
  expect(strip("alice")).toBe("alice");
});

test("branchUrl encodes every segment of the branch", () => {
  expect(branchUrl("https://git.test/acme/app", "feat/a b#1")).toBe(
    "https://git.test/acme/app/src/branch/feat/a%20b%231"
  );
});

test("pullRequestState prefers merged, then closed, then draft", () => {
  expect(pullRequestState({ merged: true, state: "closed" })).toBe("merged");
  expect(pullRequestState({ draft: true, state: "closed" })).toBe("closed");
  expect(pullRequestState({ draft: true, state: "open" })).toBe("draft");
  expect(pullRequestState({ state: "open" })).toBe("open");
});

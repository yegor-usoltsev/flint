import { expect, test } from "bun:test";

import { branchState } from "~/server/integrations/gitea-webhook/branches";

const byName = (left: string, right: string) => left > right;

const xIsNewest = (left: string, right: string) =>
  (left === "x" ? 2 : 1) > (right === "x" ? 2 : 1);

test("a branch's head is the end of its chain of moves, whatever order the moves arrived in", () => {
  const moves = [
    { after: "c", before: "b" },
    { after: "a", before: "" },
    { after: "b", before: "a" },
  ];

  expect(
    branchState(moves, { creations: 0, deletions: 0 }, () => false)
  ).toEqual({
    deleted: false,
    head: "c",
  });
  expect(
    branchState(moves.toReversed(), { creations: 0, deletions: 1 }, () => false)
  ).toEqual({
    deleted: true,
    head: "c",
  });
});

test("a deletion that arrives before anything else about the branch still counts", () => {
  expect(branchState([], { creations: 0, deletions: 1 }, byName)).toEqual({
    deleted: true,
    head: null,
  });
  expect(
    branchState(
      [{ after: "b", before: "a" }],
      { creations: 0, deletions: 1 },
      byName
    )
  ).toEqual({
    deleted: true,
    head: "b",
  });
});

test("a branch created again after a deletion is live until a second deletion, and the newer tip wins", () => {
  const lives = [
    { after: "a", before: "" },
    { after: "b", before: "a" },
    { after: "x", before: "" },
  ];

  expect(branchState(lives, { creations: 0, deletions: 1 }, xIsNewest)).toEqual(
    {
      deleted: false,
      head: "x",
    }
  );
  expect(branchState(lives, { creations: 0, deletions: 2 }, xIsNewest)).toEqual(
    {
      deleted: true,
      head: "x",
    }
  );
});

test("pushes with a gap pick the newer of the loose ends until the gap arrives", () => {
  const gap = [
    { after: "a", before: "" },
    { after: "c", before: "b" },
  ];

  expect(branchState(gap, { creations: 0, deletions: 0 }, byName).head).toBe(
    "c"
  );
  expect(
    branchState(
      [...gap, { after: "b", before: "a" }],
      { creations: 0, deletions: 0 },
      () => false
    ).head
  ).toBe("c");
});

test("a branch restored at the commit it was deleted at is live again, and a second deletion ends it", () => {
  const moves = [{ after: "a", before: "" }];

  expect(branchState(moves, { creations: 1, deletions: 1 }, byName)).toEqual({
    deleted: true,
    head: "a",
  });
  expect(branchState(moves, { creations: 2, deletions: 1 }, byName)).toEqual({
    deleted: false,
    head: "a",
  });
  expect(branchState(moves, { creations: 2, deletions: 2 }, byName)).toEqual({
    deleted: true,
    head: "a",
  });
});

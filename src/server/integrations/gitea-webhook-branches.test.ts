import { expect, test } from "bun:test";

import { branchState } from "~/server/integrations/gitea-webhook-branches";

const byName = (left: string, right: string) => left > right;

const xIsNewest = (left: string, right: string) =>
  (left === "x" ? 2 : 1) > (right === "x" ? 2 : 1);

test("a branch's head is the end of its chain of moves, whatever order the moves arrived in", () => {
  const moves = [
    { after: "c", before: "b" },
    { after: "a", before: "" },
    { after: "b", before: "a" },
  ];

  expect(branchState(moves, 0, () => false)).toEqual({
    deleted: false,
    head: "c",
  });
  expect(branchState(moves.toReversed(), 1, () => false)).toEqual({
    deleted: true,
    head: "c",
  });
});

test("a deletion that arrives before anything else about the branch still counts", () => {
  expect(branchState([], 1, byName)).toEqual({ deleted: true, head: null });
  expect(branchState([{ after: "b", before: "a" }], 1, byName)).toEqual({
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

  expect(branchState(lives, 1, xIsNewest)).toEqual({
    deleted: false,
    head: "x",
  });
  expect(branchState(lives, 2, xIsNewest)).toEqual({
    deleted: true,
    head: "x",
  });
});

test("pushes with a gap pick the newer of the loose ends until the gap arrives", () => {
  const gap = [
    { after: "a", before: "" },
    { after: "c", before: "b" },
  ];

  expect(branchState(gap, 0, byName).head).toBe("c");
  expect(
    branchState([...gap, { after: "b", before: "a" }], 0, () => false).head
  ).toBe("c");
});

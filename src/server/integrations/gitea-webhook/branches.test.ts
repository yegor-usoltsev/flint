import { expect, test } from "bun:test";

import { branchState } from "~/server/integrations/gitea-webhook/branches";

const counts = (creations: number, deletions: number) => ({
  blindCreations: 0,
  creations,
  deletions,
});

test("a branch's head is the end of its chain of moves, whatever order the moves arrived in", () => {
  const moves = [
    { after: "c", before: "b" },
    { after: "a", before: "" },
    { after: "b", before: "a" },
  ];

  expect(branchState(moves, counts(0, 0))).toEqual({
    deleted: false,
    head: "c",
  });
  expect(branchState(moves.toReversed(), counts(0, 1))).toEqual({
    deleted: true,
    head: "c",
  });
});

test("a deletion that arrives before anything else about the branch still counts", () => {
  expect(branchState([], counts(0, 1))).toEqual({ deleted: true, head: null });
  expect(branchState([{ after: "b", before: "a" }], counts(0, 1))).toEqual({
    deleted: true,
    head: "b",
  });
});

test("a branch forced back to an earlier commit has no proven head", () => {
  expect(
    branchState(
      [
        { after: "a", before: "" },
        { after: "b", before: "a" },
        { after: "a", before: "b" },
      ],
      counts(1, 0)
    )
  ).toEqual({ deleted: false, head: null });
});

test("a branch created again after a deletion is live until a second deletion, and its head stays unknown while two lives end apart", () => {
  const lives = [
    { after: "a", before: "" },
    { after: "b", before: "a" },
    { after: "x", before: "" },
  ];

  expect(branchState(lives, counts(2, 1))).toEqual({
    deleted: false,
    head: null,
  });
  expect(branchState(lives, counts(2, 2))).toEqual({
    deleted: true,
    head: null,
  });
});

test("pushes with a gap leave the head unknown until the gap arrives", () => {
  const gap = [
    { after: "a", before: "" },
    { after: "c", before: "b" },
  ];

  expect(branchState(gap, counts(1, 0)).head).toBeNull();
  expect(
    branchState([...gap, { after: "b", before: "a" }], counts(1, 0)).head
  ).toBe("c");
});

test("a branch restored at the commit it was deleted at is live again, and a second deletion ends it", () => {
  const moves = [{ after: "a", before: "" }];

  expect(branchState(moves, counts(1, 1))).toEqual({
    deleted: true,
    head: "a",
  });
  expect(branchState(moves, counts(2, 1))).toEqual({
    deleted: false,
    head: "a",
  });
  expect(branchState(moves, counts(2, 2))).toEqual({
    deleted: true,
    head: "a",
  });
});

test("a branch recreated at its first commit after a push has no proven head, since the push may belong to either life", () => {
  expect(
    branchState(
      [
        { after: "a", before: "" },
        { after: "b", before: "a" },
      ],
      counts(2, 1)
    )
  ).toEqual({ deleted: false, head: null });
});

test("a branch restored at the commit it ended on keeps that head, whichever life the earlier pushes belong to", () => {
  expect(
    branchState(
      [
        { after: "a", before: "" },
        { after: "b", before: "a" },
        { after: "b", before: "" },
      ],
      counts(2, 1)
    )
  ).toEqual({ deleted: false, head: "b" });
});

test("a creation whose start was not recorded leaves the head unknown instead of inheriting an earlier life's", () => {
  expect(
    branchState([{ after: "a", before: "" }], {
      blindCreations: 1,
      creations: 2,
      deletions: 1,
    })
  ).toEqual({ deleted: false, head: null });
  expect(
    branchState([{ after: "a", before: "" }], {
      blindCreations: 0,
      creations: 2,
      deletions: 1,
    })
  ).toEqual({ deleted: false, head: "a" });
});

const sha = (index: number) => `c${index}`;

test("a history of 50,000 moves is judged without deep recursion and quickly", () => {
  const length = 50_000;

  const moves = [
    { after: sha(0), before: "" },
    ...Array.from({ length }, (_, index) => ({
      after: sha(index + 1),
      before: sha(index),
    })),
    { after: sha(length), before: "" },
  ];

  const started = performance.now();
  const state = branchState(moves, counts(2, 1));
  const elapsed = performance.now() - started;

  expect(state).toEqual({ deleted: false, head: sha(length) });
  expect(elapsed).toBeLessThan(1000);
});

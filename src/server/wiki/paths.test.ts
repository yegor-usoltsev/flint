import { expect, test } from "bun:test";

import { parentOf, restoredSuffix, titleFromPath } from "~/server/wiki/paths";

test("titleFromPath capitalizes the last segment and spaces its separators", () => {
  expect(titleFromPath("guides/getting_started")).toBe("Getting started");
  expect(titleFromPath("release-notes.v2")).toBe("Release notes v2");
  expect(titleFromPath("Already")).toBe("Already");
});

test("parentOf drops the last segment", () => {
  expect(parentOf("a/b/c")).toBe("a/b");
  expect(parentOf("a/b")).toBe("a");
  expect(parentOf("root")).toBe("");
});

test("restoredSuffix keeps the first attempt and numbers later ones", () => {
  expect(restoredSuffix(1)).toBe("");
  expect(restoredSuffix(2)).toBe("-restored");
  expect(restoredSuffix(3)).toBe("-restored-2");
  expect(restoredSuffix(10)).toBe("-restored-9");
});

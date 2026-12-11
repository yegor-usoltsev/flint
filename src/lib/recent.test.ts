import { expect, test } from "bun:test";

import { Schema } from "effect";

import { clearRecent, forgetRecent, rememberRecent } from "~/lib/recent";
import type { RecentItem } from "~/lib/recent";

import { memoryStorage } from "../../test/storage";

const items = memoryStorage();

const page = (path: string): RecentItem => ({
  href: `/doc/${path}`,
  kind: "page",
  label: path,
  title: path,
});

const stored = (slug: string) =>
  Schema.decodeUnknownSync(
    Schema.Array(Schema.Struct({ label: Schema.String }))
  )(JSON.parse(items.get(`flint:recent:${slug}`) ?? "[]")).map(
    (item) => item.label
  );

test("forgetting a deleted page drops only the matching entries", () => {
  rememberRecent("acme", page("guides"));
  rememberRecent("acme", page("guides/faq"));
  rememberRecent("acme", page("notes"));

  forgetRecent("acme", (item) => item.label.startsWith("guides"));

  expect(stored("acme")).toEqual(["notes"]);
});

test("signing out clears every workspace's recent items and nothing else", () => {
  items.set("theme", "dark");
  rememberRecent("acme", page("notes"));
  rememberRecent("other", page("plans"));

  clearRecent();

  expect([...items.keys()]).toEqual(["theme"]);
});

test("clearRecent does not throw when storage is blocked", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get: () => {
      throw new DOMException("blocked", "SecurityError");
    },
  });

  try {
    expect(() => {
      clearRecent();
    }).not.toThrow();
  } finally {
    if (original !== undefined) {
      Object.defineProperty(globalThis, "localStorage", original);
    }
  }
});

test("a list stored by the released version is kept, without keys it never defined", () => {
  items.set(
    "flint:recent:acme",
    JSON.stringify([
      {
        extra: "ignored",
        href: "/acme/issue/ENG-1",
        kind: "issue",
        label: "ENG-1",
        statusId: "s1",
        title: "First",
      },
      { href: "/doc/p1", kind: "page", label: "docs", title: "Docs" },
    ])
  );

  rememberRecent("acme", page("notes"));

  expect(JSON.parse(items.get("flint:recent:acme") ?? "[]")).toEqual([
    { href: "/doc/notes", kind: "page", label: "notes", title: "notes" },
    {
      href: "/acme/issue/ENG-1",
      kind: "issue",
      label: "ENG-1",
      statusId: "s1",
      title: "First",
    },
    { href: "/doc/p1", kind: "page", label: "docs", title: "Docs" },
  ]);
});

test("a stored list with one malformed entry, or that is not a list, is discarded whole", () => {
  for (const raw of [
    JSON.stringify([
      { href: "/doc/p1", kind: "page", label: "docs", title: "Docs" },
      { href: "/doc/p2", kind: "folder", label: "x", title: "X" },
    ]),
    JSON.stringify([{ href: "/doc/p1", kind: "page", label: "docs" }]),
    JSON.stringify({ href: "/doc/p1" }),
    "not json",
  ]) {
    items.set("flint:recent:acme", raw);
    rememberRecent("acme", page("notes"));
    expect(stored("acme")).toEqual(["notes"]);
  }
});

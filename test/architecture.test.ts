import { expect, test } from "bun:test";

const rules = [
  {
    call: /\bissues\s*\.update\(/u,
    files: "src/{components,hooks,lib,routes}/**/*.{ts,tsx}",
    owner: "src/lib/use-update-issue.ts",
    rule: "the browser changes issues through writeIssue, whose queue per issue keeps optimistic edits and conflicts consistent",
  },
  {
    call: /\bstorage\s*\.delete\(/u,
    files: "src/server/**/*.ts",
    owner: "src/server/storage/deletions.ts",
    rule: "objects are deleted only through the object_deletions queue, so a committed attachment never loses its file",
  },
  {
    call: /\bjobs: true\b/u,
    files: "src/**/*.ts",
    owner: "src/server/plugins/runtime.ts",
    rule: "only the server's boot starts the background jobs",
  },
];

test.each(rules)("$rule", async ({ call, files, owner }) => {
  const callers: string[] = [];

  for await (const file of new Bun.Glob(files).scan()) {
    if (!file.includes(".test.") && call.test(await Bun.file(file).text())) {
      callers.push(file);
    }
  }

  expect(callers).toEqual([owner]);
});

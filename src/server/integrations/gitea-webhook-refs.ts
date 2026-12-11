import type { GitLink } from "~/lib/api-types";

export const issueKeyMatcher = (projectKeys: readonly string[]) => {
  const pattern = new RegExp(
    `(?<![a-z0-9])(${projectKeys.join("|")})-(\\d{1,9})(?![a-z0-9])`,
    "giu"
  );

  return (text: string) =>
    projectKeys.length === 0
      ? []
      : [...text.matchAll(pattern)].map(
          ([, key = "", number = ""]) =>
            `${key.toUpperCase()}-${Number(number)}`
        );
};

export const ownerStripper =
  (usernames: ReadonlySet<string>) => (ref: string) => {
    const [owner = "", ...rest] = ref.split("/");

    return rest.length > 0 && usernames.has(owner.toLowerCase())
      ? rest.join("/")
      : ref;
  };

export const branchUrl = (repoUrl: string, branch: string) =>
  `${repoUrl}/src/branch/${branch.split("/").map(encodeURIComponent).join("/")}`;

export const pullRequestState = ({
  draft = false,
  merged = false,
  state,
}: {
  draft?: boolean;
  merged?: boolean;
  state: string;
}): GitLink["state"] => {
  if (merged) {
    return "merged";
  }

  if (state === "closed") {
    return "closed";
  }

  return draft ? "draft" : "open";
};

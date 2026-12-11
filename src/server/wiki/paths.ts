export const titleFromPath = (path: string) => {
  const name = (path.split("/").at(-1) ?? path).replaceAll(/[_.-]+/gu, " ");

  return name.charAt(0).toUpperCase() + name.slice(1);
};

export const parentOf = (path: string) =>
  path.split("/").slice(0, -1).join("/");

export const restoredSuffix = (attempt: number) => {
  if (attempt === 1) {
    return "";
  }

  return attempt === 2 ? "-restored" : `-restored-${attempt - 1}`;
};

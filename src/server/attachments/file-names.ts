export const cleanFilename = (name: string) => {
  const base = name
    .replaceAll("%22", '"')
    .replace(/^.*[\\/]/u, "")
    .replaceAll(/\p{Cc}/gu, "");

  const trimmed = base.trim().slice(0, 200);

  return trimmed === "" ? "file" : trimmed;
};

export const cleanContentType = (type: string) => {
  const essence = type.split(";")[0]?.trim().toLowerCase() ?? "";

  return /^[\w.+-]+\/[\w.+-]+$/u.test(essence)
    ? essence
    : "application/octet-stream";
};

export const withExtension = (
  filename: string,
  extensions: readonly string[]
) => {
  const extension = /\.[^.]*$/u.exec(filename)?.[0] ?? "";

  return extensions.includes(extension.toLowerCase())
    ? filename
    : `${filename.slice(0, filename.length - extension.length)}${extensions[0]}`;
};

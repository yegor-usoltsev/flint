import type { MarkdownEditor } from "~/components/markdown-editor";

let loaded: typeof MarkdownEditor | null = null;

export const loadEditor = async () => {
  // oxlint-disable-next-line no-restricted-imports -- This is the import that splits the chunk.
  const module = await import("~/components/markdown-editor");

  loaded = module.MarkdownEditor;

  return { default: module.MarkdownEditor };
};

export const loadedEditor = () => loaded;

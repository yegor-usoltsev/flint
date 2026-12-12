import type {
  JSONContent,
  MarkdownLexerConfiguration,
  MarkdownToken,
  NodeConfig,
  NodeViewRenderer,
} from "@tiptap/core";
import { CodeBlock } from "@tiptap/extension-code-block";
import { CodeBlockLowlight } from "@tiptap/extension-code-block-lowlight";
import {
  ListItem,
  OrderedList,
  TaskItem,
  TaskList,
} from "@tiptap/extension-list";
import {
  Table,
  TableCell,
  TableHeader,
  TableKit,
  TableView,
} from "@tiptap/extension-table";
import { Markdown, MarkdownManager } from "@tiptap/markdown";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import type { Transaction } from "@tiptap/pm/state";
import { Mapping, ReplaceStep } from "@tiptap/pm/transform";
import { StarterKit } from "@tiptap/starter-kit";
import { Schema } from "effect";
import type { createLowlight } from "lowlight";

import { detailsExtensions } from "~/lib/markdown-details";
import { mediaExtensions } from "~/lib/markdown-media";

type Lowlight = ReturnType<typeof createLowlight>;

const safeUrl = /^(?:https?:|mailto:|\/(?![/\\])|#)/iu;

export const isSafeUrl = (url: string) =>
  safeUrl.test(url.trim()) && !/\p{Cc}/u.test(url.trim());

const escapeText = (text: string) =>
  text
    .replaceAll(
      /[\\`*[\]~]|_(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])_/gu,
      String.raw`\$&`
    )
    .replaceAll(/<(?=[\p{L}/!?])/gu, String.raw`\<`)
    .replaceAll(/&(?=#?\w+;)/gu, String.raw`\&`)
    .replace(/^>/u, String.raw`\>`);

type EncodeText = (
  this: MarkdownManager,
  text: string,
  node: JSONContent,
  parent?: JSONContent
) => string;

const EncodeTextSchema = Schema.declare(
  (value: unknown): value is EncodeText => typeof value === "function"
);

const encodeText = Schema.decodeUnknownSync(EncodeTextSchema)(
  Object.getOwnPropertyDescriptor(
    MarkdownManager.prototype,
    "encodeTextForMarkdown"
  )?.value
);

const blockMarkers = [
  /^#{1,6}(?:\s|$)/u,
  /^[-+](?:\s|$)/u,
  /^(?:-+|=+)\s*$/u,
  /^>/u,
];

const escapeLineStart = (line: string) =>
  blockMarkers.some((marker) => marker.test(line))
    ? `\\${line}`
    : line.replace(/^(?<number>\d{1,9})(?=[.)](?:\s|$))/u, "$<number>\\");

const codeTypes = new Set(["code", "codeBlock"]);

const startsLine = (node: JSONContent, parent?: JSONContent) => {
  const siblings = parent?.content ?? [];
  const index = siblings.indexOf(node);

  return index <= 0 || siblings[index - 1]?.type === "hardBreak";
};

// Tiptap writes `<` and `&` as HTML entities, which agents then read through the CLI; backslash escapes keep the source readable and stable. It also leaves block markers such as `# ` or `1. ` at a line start unescaped, which turns a literal paragraph into a heading or list on the next parse.
Reflect.set(
  MarkdownManager.prototype,
  "encodeTextForMarkdown",
  function encodeTextForMarkdown(
    this: MarkdownManager,
    text: string,
    node: JSONContent,
    parent?: JSONContent
  ) {
    const inCode =
      codeTypes.has(parent?.type ?? "") ||
      (node.marks ?? []).some((mark) => codeTypes.has(mark.type));

    if (inCode) {
      return text;
    }

    const escaped =
      encodeText.call(this, text, node, parent) === text
        ? text
        : escapeText(text);

    return escaped
      .split("\n")
      .map((line, index) =>
        index > 0 || startsLine(node, parent) ? escapeLineStart(line) : line
      )
      .join("\n");
  }
);

// In the browser Tiptap parses raw HTML through the schema, which drops `<script>` text and turns `<b>` into bold on the next save; keeping it literal matches the server and leaves only media lines (`markdown-media.ts`) as HTML.
Reflect.set(
  MarkdownManager.prototype,
  "parseHTMLToken",
  (token: {
    block?: boolean;
    raw?: string;
    text?: string;
  }): JSONContent | null => {
    const text = (token.text ?? token.raw ?? "").trimEnd();

    if (text === "") {
      return null;
    }

    return token.block === true
      ? { content: [{ text, type: "text" }], type: "paragraph" }
      : { text, type: "text" };
  }
);

const fence = (marker: "`" | "~", code: string) =>
  marker.repeat(
    Math.max(
      3,
      ...[...code.matchAll(marker === "`" ? /`+/gu : /~+/gu)].map(
        ([run]) => run.length + 1
      )
    )
  );

// Tiptap always fences with three backticks, so a block holding its own fence (a Markdown example) breaks apart on the next parse.
const renderFence: NodeConfig["renderMarkdown"] = (node, helpers) => {
  const language = String(node.attrs?.["language"] ?? "");
  const code = helpers.renderChildren(node.content ?? []);
  const marker = fence(language.includes("`") ? "~" : "`", code);

  return `${marker}${language}\n${code}\n${marker}`;
};

const codeBlock = (
  lowlight: Lowlight | undefined,
  view: NodeViewRenderer | undefined
) => {
  const config = {
    addNodeView: () => view ?? null,
    renderMarkdown: renderFence,
  };

  return lowlight === undefined
    ? CodeBlock.extend(config)
    : CodeBlockLowlight.extend(config).configure({ lowlight });
};

class ScrollingTableView extends TableView {
  constructor(...args: ConstructorParameters<typeof TableView>) {
    super(...args);
    this.dom.tabIndex = 0;
  }
}

// GFM table cells hold no newlines, so Tiptap writes a line break in a cell as `<br>`; reading it back as a break keeps the cell stable, while raw HTML elsewhere stays text.
const lineBreak = /^<br\s*\/?>$/iu;

const withBreaks = (tokens: MarkdownToken[] = []): MarkdownToken[] =>
  tokens.map((token) => {
    if (token.type === "html" && lineBreak.test(token.raw?.trim() ?? "")) {
      return { raw: token.raw, type: "br" };
    }

    return token.tokens === undefined
      ? token
      : { ...token, tokens: withBreaks(token.tokens) };
  });

const TokenSchema = Schema.declare(
  (value: unknown): value is MarkdownToken =>
    typeof value === "object" && value !== null
);

const CellsSchema = Schema.UndefinedOr(Schema.Array(TokenSchema));

const decodeCells = Schema.decodeUnknownSync(CellsSchema);

const decodeRows = Schema.decodeUnknownSync(
  Schema.UndefinedOr(Schema.Array(CellsSchema))
);

const cellBreaks = (cell: MarkdownToken) => ({
  ...cell,
  tokens: withBreaks(cell.tokens),
});

// Tiptap wraps a table in newlines, which become an extra blank line on each side.
const table = Table.extend({
  parseMarkdown(token, helpers) {
    const header = decodeCells(token["header"]);
    const rows = decodeRows(token["rows"]);

    return (
      this.parent?.(
        {
          ...token,
          header: header?.map(cellBreaks),
          rows: rows?.map((row) => row?.map(cellBreaks)),
        },
        helpers
      ) ?? []
    );
  },
  renderMarkdown(node, helpers, context) {
    return (this.parent?.(node, helpers, context) ?? "").trim();
  },
}).configure({ resizable: false, View: ScrollingTableView });

const taskItem = TaskItem.extend({
  addNodeView() {
    const view = this.parent?.();

    if (view === null || view === undefined) {
      return null;
    }

    return (props) => {
      const rendered = view(props);

      const checkbox = rendered.dom?.querySelector("input");

      checkbox?.addEventListener("change", () => {
        const pos = props.getPos();

        const node =
          pos === undefined ? null : props.editor.state.doc.nodeAt(pos);

        if (
          props.editor.isEditable ||
          pos === undefined ||
          node?.attrs["checked"] === checkbox.checked
        ) {
          return;
        }

        props.editor.view.dispatch(
          props.editor.state.tr.setNodeMarkup(pos, undefined, {
            ...node?.attrs,
            checked: checkbox.checked,
          })
        );
      });

      return rendered;
    };
  },
});

const isEmptyParagraph = (node?: JSONContent) =>
  node?.type === "paragraph" && (node.content ?? []).length === 0;

const withLeadingParagraph = (content: JSONContent[] = []) => {
  const start = content.findIndex((node) => !isEmptyParagraph(node));
  const rest = start === -1 ? [] : content.slice(start);

  if (rest.length === 0) {
    return [{ type: "paragraph" }];
  }

  return rest[0]?.type === "paragraph"
    ? rest
    : [{ type: "paragraph" }, ...rest];
};

const adjacentLists = (doc: ProseMirrorNode) => {
  const joins: number[] = [];

  doc.descendants((node, pos, parent, index) => {
    if (
      index > 0 &&
      node.type.isInGroup("list") &&
      parent?.child(index - 1).sameMarkup(node) === true
    ) {
      joins.push(pos);
    }

    return !node.isTextblock;
  });

  return joins;
};

const replacesDocument = (transaction: Transaction) =>
  transaction.steps.some(
    (step, index) =>
      step instanceof ReplaceStep &&
      step.from === 0 &&
      step.to === transaction.docs[index]?.content.size
  );

const joinAdjacentLists = new Plugin({
  appendTransaction: (transactions, oldState, state) => {
    if (
      !transactions.some((transaction) => transaction.docChanged) ||
      transactions.some(replacesDocument)
    ) {
      return null;
    }

    const mapping = new Mapping(
      transactions.flatMap((transaction) => transaction.mapping.maps)
    );

    const existing = new Set(
      adjacentLists(oldState.doc).map((pos) => mapping.map(pos))
    );

    const joins = adjacentLists(state.doc).filter((pos) => !existing.has(pos));

    if (joins.length === 0) {
      return null;
    }

    const { tr } = state;

    for (const pos of joins.toReversed()) {
      tr.join(pos);
    }

    return tr;
  },
});

const listItem = ListItem.extend({
  addProseMirrorPlugins() {
    return [...(this.parent?.() ?? []), joinAdjacentLists];
  },
  parseMarkdown(token, helpers) {
    if (
      token.tokens?.[0]?.type === "heading" &&
      /^#{1,6}(?:[ \t]|$)/u.test(token.tokens[0].raw ?? "")
    ) {
      return {
        content: withLeadingParagraph(helpers.parseChildren(token.tokens)),
        type: "listItem",
      };
    }

    const item = this.parent?.(token, helpers);

    return item === undefined || Array.isArray(item)
      ? (item ?? [])
      : { ...item, content: withLeadingParagraph(item.content) };
  },
  renderMarkdown(node, helpers, context) {
    const content = withLeadingParagraph(node.content);

    const markdown =
      this.parent?.({ ...node, content }, helpers, context) ?? "";

    return isEmptyParagraph(content[0]) && content.length > 1
      ? markdown.replace(/^(?<marker>[^\n]*?)(?:&nbsp;)?\n[ \t]*/u, "$<marker>")
      : markdown;
  },
});

const unindentItem = (source: string, width: number) =>
  source
    .split("\n")
    .map((line) =>
      line.slice(Math.min(width, line.length - line.trimStart().length))
    )
    .join("\n");

const withContinuationBlocks = (
  item: MarkdownToken,
  first: string,
  source: string,
  blocks: MarkdownToken[],
  lexer: MarkdownLexerConfiguration
): MarkdownToken => {
  const paragraph = item.tokens?.[0];

  if (paragraph?.type !== "paragraph" || first.trim() === "") {
    return item;
  }

  const paragraphLines = (paragraph.raw ?? "").split("\n").length;

  const parsedParagraph =
    blocks[0]?.type === "list"
      ? lexer.blockTokens(`\\${source}`)[0]
      : blocks[0];

  const length =
    parsedParagraph?.type === "paragraph"
      ? Math.min(
          paragraphLines,
          (parsedParagraph.raw ?? "").trimEnd().split("\n").length
        )
      : paragraphLines;

  const continuation = source
    .split("\n")
    .slice(length)
    .join("\n")
    .replace(/^(?:[ \t]*\n)+/u, "")
    .trimEnd();

  const mainText = (paragraph.raw ?? "")
    .split("\n")
    .slice(0, length)
    .join("\n");

  const continuationBlocks = lexer.blockTokens(continuation);

  return continuationBlocks.length === 0
    ? item
    : {
        ...item,
        tokens: [
          length < paragraphLines
            ? {
                ...paragraph,
                raw: mainText,
                tokens: lexer.inlineTokens(mainText),
              }
            : paragraph,
          ...continuationBlocks,
          ...(item.tokens?.filter(
            (token) => token.type === "list" && token["ordered"] === true
          ) ?? []),
        ],
      };
};

const blockFirstItem = (
  item: MarkdownToken,
  lexer: MarkdownLexerConfiguration
): MarkdownToken => {
  const original = () => ({
    ...item,
    tokens: item.tokens?.map((token) =>
      token.type === "list" && token["ordered"] === true
        ? {
            ...token,
            items: token.items?.map((child) => blockFirstItem(child, lexer)),
          }
        : token
    ),
  });

  const raw = item.raw ?? "";

  const match = /^(?<prefix>[ \t]*[^\s.)]+[.)][ \t]+)(?<first>[^\n]*)/u.exec(
    raw
  );

  if (match === null) {
    return original();
  }

  const width = match.groups?.["prefix"]?.length ?? 0;
  const first = match.groups?.["first"] ?? "";
  const source = first + unindentItem(raw.slice(match[0].length), width);

  const blocks = lexer.blockTokens(source);
  const type = blocks[0]?.type;

  if (
    type === undefined ||
    ["paragraph", "text", "space", "html", "list"].includes(type) ||
    (type === "heading" && !/^#{1,6}(?:[ \t]|$)/u.test(first))
  ) {
    return withContinuationBlocks(original(), first, source, blocks, lexer);
  }

  const nested =
    item.tokens?.filter(
      (token) => token.type === "list" && token["ordered"] === true
    ) ?? [];

  return {
    ...item,
    tokens:
      nested.length === 0
        ? blocks
        : lexer.blockTokens(
            [
              source,
              ...nested.map((token) => unindentItem(token.raw ?? "", width)),
            ].join("\n")
          ),
  };
};

const orderedList = OrderedList.extend({
  markdownTokenizer: {
    ...OrderedList.config.markdownTokenizer,
    name: "orderedList",
    tokenize: (source, tokens, lexer) => {
      const token = OrderedList.config.markdownTokenizer?.tokenize(
        source,
        tokens,
        lexer
      );

      return token === undefined
        ? undefined
        : {
            ...token,
            items: token.items?.map((item) => blockFirstItem(item, lexer)),
          };
    },
  },
  parseMarkdown(token, helpers) {
    const list = this.parent?.(token, helpers);

    return list === undefined || Array.isArray(list)
      ? (list ?? [])
      : {
          ...list,
          content: list.content?.map((item) =>
            item.type === "listItem"
              ? { ...item, content: withLeadingParagraph(item.content) }
              : item
          ),
        };
  },
});

const tableCell = TableCell.extend({ content: "paragraph+" });

const tableHeader = TableHeader.extend({ content: "paragraph+" });

export const markdownExtensions = ({
  codeBlockView,
  lowlight,
  onReadOnlyChecked,
}: {
  codeBlockView?: NodeViewRenderer;
  lowlight?: Lowlight;
  onReadOnlyChecked?: () => boolean;
} = {}) => [
  StarterKit.configure({
    codeBlock: false,
    link: {
      autolink: true,
      isAllowedUri: (url) => isSafeUrl(url),
      openOnClick: false,
      shouldAutoLink: (url) => isSafeUrl(url) || !url.includes(":"),
    },
    listItem: false,
    orderedList: false,
    paragraph: false,
    underline: false,
  }),
  listItem,
  orderedList,
  codeBlock(lowlight, codeBlockView),
  TaskList,
  taskItem.configure({ nested: true, onReadOnlyChecked }),
  table,
  TableKit.configure({ table: false, tableCell: false, tableHeader: false }),
  tableCell,
  tableHeader,
  ...mediaExtensions,
  ...detailsExtensions,
  Markdown.configure({ markedOptions: { gfm: true } }),
];

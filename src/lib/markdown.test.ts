import { describe, expect, test } from "bun:test";

import { Editor, getSchema } from "@tiptap/core";
import type { JSONContent } from "@tiptap/core";
import { listHelpers } from "@tiptap/extension-list";
import { MarkdownManager } from "@tiptap/markdown";

import { markdownExtensions } from "~/lib/markdown";
import { normalizeMarkdown } from "~/lib/markdown-changes";

const manager = new MarkdownManager({ extensions: markdownExtensions() });

const schema = getSchema(markdownExtensions());

const roundTrip = (markdown: string) =>
  manager.serialize(manager.parse(markdown));

const textParagraph = (text: string): JSONContent => ({
  content: [{ text, type: "text" }],
  type: "paragraph",
});

const issue = `## Context

Reported by a teammate while working on release 3. See ENG-12 and [the spec](https://example.com/spec).

Steps to reproduce:

1. Open the project board.
2. Drag a card across columns.
3. Reload the page.

## Checklist

- [x] Reproduce locally
- [ ] Fix the bug
  - [ ] Nested step
- [ ] Ship it

\`\`\`ts
const answer = await api(\`/issues/ENG-1\`);
\`\`\`

The \`sort_key\` column compares bytes, so 2 < 3 & a > b holds for snake_case_names.`;

const media = `Before the media.

![Diagram](/files/0193a1b2-0000-7000-8000-000000000000)

<img src="/files/0193a1b2-0000-7000-8000-000000000001" alt="Screenshot" width="320">

<video src="/files/0193a1b2-0000-7000-8000-000000000002" controls width="480"></video>

<video src="https://example.com/clip.webm" controls></video>

<audio src="/files/0193a1b2-0000-7000-8000-000000000003" controls></audio>

After the media.`;

const wiki = `# Deploy guide

Production runs on **one** server with *Postgres* and ~~Meilisearch~~ S3.

> Keep the token out of the repository.

- Install Bun
- Copy \`.env.example\`
  - Set \`APP_URL\`

| Variable | Default |
| --- | --- |
| \`PORT\` | 4700 |

![Diagram](/files/0193a1b2-0000-7000-8000-000000000000)

---

Line one
line two`;

describe("markdown round trip", () => {
  test.each([
    ["issue", issue],
    ["wiki", wiki],
    ["media", media],
  ])("keeps a typical %s document stable", (_name, markdown) => {
    const once = roundTrip(markdown);

    expect(roundTrip(once)).toBe(once);
  });

  test("keeps an issue description unchanged", () => {
    expect(roundTrip(issue)).toBe(issue);
  });

  test("keeps raw HTML as literal text", () => {
    const once = roundTrip("Before <script>alert(1)</script> after");

    expect(once).toBe(String.raw`Before \<script>alert(1)\</script> after`);
    expect(manager.parse(once).content?.[0]?.content).toEqual([
      { text: "Before <script>alert(1)</script> after", type: "text" },
    ]);
  });

  test("escapes only text that would turn into markup", () => {
    expect(roundTrip(String.raw`a \*b\* and \_c\_ and \&amp; d`)).toBe(
      String.raw`a \*b\* and \_c\_ and \&amp; d`
    );
  });

  test.each([
    String.raw`\# not a heading`,
    String.raw`\- not a list`,
    String.raw`\+ not a list`,
    String.raw`1\. not a list`,
    String.raw`2\) not a list`,
    String.raw`\---`,
    String.raw`\> not a quote`,
    "first line\\\n\\# second line",
    "first line\n\\===",
    "first line\n\\# second line",
  ])("keeps %j a literal paragraph", (markdown) => {
    const literal = manager.parse(markdown).content;

    expect(literal?.map((node) => node.type)).toEqual(["paragraph"]);
    expect(manager.parse(roundTrip(markdown)).content).toEqual(literal);
  });

  test("leaves block markers inside a line alone", () => {
    expect(roundTrip("Item 1. costs - nothing # really")).toBe(
      "Item 1. costs - nothing # really"
    );
  });
});

const blocks = `Code:

\`\`\`python
def answer():
    return 42
\`\`\`

\`\`\`
no language
\`\`\`

\`\`\`mermaid
graph LR
  A[Todo] --> B[In Progress] --> C[Done]
\`\`\`

| Name | Value |
| ---- | ----- |
| a    | 1     |
|      |       |

Done.`;

describe("editor blocks", () => {
  test("keeps code fences, diagrams and tables unchanged", () => {
    expect(roundTrip(blocks)).toBe(blocks);
  });

  test("stores the language in the fence info string", () => {
    const [code] = manager.parse("```ts\nconst a = 1;\n```").content ?? [];

    expect(code).toMatchObject({
      attrs: { language: "ts" },
      type: "codeBlock",
    });
    expect(
      manager.serialize({
        content: [
          {
            attrs: { language: "mermaid" },
            content: [{ text: "graph TD\n  A --> B", type: "text" }],
            type: "codeBlock",
          },
        ],
        type: "doc",
      })
    ).toBe("```mermaid\ngraph TD\n  A --> B\n```");
  });
  test.each([
    "````markdown\nUse a fence:\n\n```ts\nconst a = 1;\n```\n````",
    "```\nInline ``code`` and ~~~ tildes\n```",
    "~~~a`b\ncode with ``` inside\n~~~",
  ])("keeps a code block that holds fences intact: %#", (markdown) => {
    const [code, ...rest] = manager.parse(markdown).content ?? [];

    expect(rest).toEqual([]);
    expect(code?.type).toBe("codeBlock");
    expect(roundTrip(markdown)).toBe(markdown);
    expect(roundTrip(roundTrip(markdown))).toBe(markdown);
  });

  const cellBreaks = `| Step | Notes |
| ---- | ----- |
| Deploy | First line<br>Second line |
| Check<br>twice | <b>bold</b> and <BR/> |`;

  test("keeps line breaks in table cells as breaks", () => {
    const once = roundTrip(cellBreaks);
    const [table] = manager.parse(cellBreaks).content ?? [];

    expect(table?.content?.[1]?.content?.[1]?.content?.[0]?.content).toEqual([
      { text: "First line", type: "text" },
      { type: "hardBreak" },
      { text: "Second line", type: "text" },
    ]);
    expect(once).toContain("| First line<br>Second line |");
    expect(once).toContain(String.raw`\<b>bold\</b> and<br>`);
    expect(roundTrip(once)).toBe(once);
  });

  test.each([
    ["- ```ts\n  const a = 1;\n  ```\n- next", "codeBlock"],
    ["- | a   | b   |\n  | --- | --- |\n  | 1   | 2   |\n- next", "table"],
    ["- # Heading", "heading"],
    ["- outer\n  - # Heading\n  - next", "bulletList"],
    ["1. ```ts\n   const a = 1;\n   ```\n2. two", "codeBlock"],
    ["1. before\n2. ```ts\n   const a = 1;\n   ```\n3. after", "codeBlock"],
    ["1. before\n2. ```ts\n   const a = 1;\n   ```", "codeBlock"],
    ["1. ```md\n   1. code\n   ```\n2. two", "codeBlock"],
    ["1. ```ts\n     indented code\n   ```\n2. two", "codeBlock"],
    ["9. ```ts\n   code\n   ```\n10. ten", "codeBlock"],
    ["1. # Heading", "heading"],
    ["1. # Heading\n   1. child\n   2. next\n2. two", "heading"],
    [
      "1. # Heading\n\n   paragraph\n   - [ ] task\n   - [x] done\n2. next",
      "heading",
    ],
    ["a. # Heading\nb. next", "heading"],
    ["A. # Heading\nB. next", "heading"],
    ["i. # Heading\nii. next", "heading"],
    ["I. # Heading\nII. next", "heading"],
    ["1. | a   | b   |\n   | --- | --- |\n   | 1   | 2   |\n2. two", "table"],
    ['1. <img src="/files/a" alt="image" width="320">\n2. two', "image"],
    ['1. <video src="/files/a" controls></video>\n2. two', "video"],
    ['1. <audio src="/files/a" controls></audio>\n2. two', "audio"],
    ["1. outer\n   1. # Heading\n   2. next\n2. two", "orderedList"],
    ["- outer\n  1. ```ts\n     code\n     ```\n  2. next", "orderedList"],
    ["1. - [ ] task\n   - [x] done\n2. two", "taskList"],
  ])(
    "keeps a list item that starts with a block: %#",
    (markdown, blockType) => {
      const doc = manager.parse(markdown);
      const once = manager.serialize(doc);

      schema.nodeFromJSON(doc).check();
      expect(
        doc.content?.[0]?.content?.some(
          (item) =>
            item.content?.some((node) => node.type === blockType) === true
        )
      ).toBe(true);
      expect(manager.parse(once)).toEqual(doc);
      expect(once).toBe(markdown);
      expect(roundTrip(once)).toBe(once);
    }
  );

  test.each<[string, JSONContent]>([
    [
      "```ts\ncode\n  indented\n```",
      {
        attrs: { language: "ts" },
        content: [{ text: "code\n  indented", type: "text" }],
        type: "codeBlock",
      },
    ],
    [
      "# Heading",
      {
        attrs: { level: 1 },
        content: [{ text: "Heading", type: "text" }],
        type: "heading",
      },
    ],
    [
      "> quote\n> next",
      {
        content: [textParagraph("quote\nnext")],
        type: "blockquote",
      },
    ],
    [
      "- child\n  - grandchild\n- next",
      {
        content: [
          {
            content: [
              textParagraph("child"),
              {
                content: [
                  {
                    content: [textParagraph("grandchild")],
                    type: "listItem",
                  },
                ],
                type: "bulletList",
              },
            ],
            type: "listItem",
          },
          {
            content: [textParagraph("next")],
            type: "listItem",
          },
        ],
        type: "bulletList",
      },
    ],
    [
      "| a | b |\n| --- | --- |\n| c | d |",
      {
        content: [
          {
            content: ["a", "b"].map((text) => ({
              content: [textParagraph(text)],
              type: "tableHeader",
            })),
            type: "tableRow",
          },
          {
            content: ["c", "d"].map((text) => ({
              content: [textParagraph(text)],
              type: "tableCell",
            })),
            type: "tableRow",
          },
        ],
        type: "table",
      },
    ],
    [
      "- [ ] task\n- [x] done",
      {
        content: [
          {
            attrs: { checked: false },
            content: [textParagraph("task")],
            type: "taskItem",
          },
          {
            attrs: { checked: true },
            content: [textParagraph("done")],
            type: "taskItem",
          },
        ],
        type: "taskList",
      },
    ],
  ])(
    "keeps continuation blocks after an ordered item's paragraph: %#",
    (block, expected) => {
      for (const marker of ["1.", "10.", "a.", "A.", "i.", "I.", "IV)"]) {
        for (const separator of ["\n", "\n\n"]) {
          for (const text of ["a", "A. Smith wrote"]) {
            const continuation = block
              .split("\n")
              .map((line) => `${" ".repeat(marker.length + 1)}${line}`)
              .join("\n");

            const markdown = `${marker} ${text}${separator}${continuation}`;
            const doc = manager.parse(markdown);
            const once = manager.serialize(doc);

            expect(doc.content?.[0]?.content?.[0]?.content).toEqual([
              textParagraph(text),
              expected,
            ]);
            schema.nodeFromJSON(doc).check();
            expect(manager.parse(once)).toEqual(doc);
            expect(roundTrip(once)).toBe(once);
          }
        }
      }
    }
  );

  test("keeps continuation blocks in nested and loose ordered items", () => {
    const markdown =
      "1. outer\n   10. child\n\n       ```\n       code\n       ```\n\n2. next\n\n   paragraph\n\n   > quote";

    const doc = manager.parse(markdown);
    const items = doc.content?.[0]?.content;
    const once = manager.serialize(doc);

    expect(items?.[0]?.content?.[1]?.content?.[0]?.content).toEqual([
      textParagraph("child"),
      {
        attrs: { language: null },
        content: [{ text: "code", type: "text" }],
        type: "codeBlock",
      },
    ]);
    expect(items?.[1]?.content?.map((node) => node.type)).toEqual([
      "paragraph",
      "paragraph",
      "blockquote",
    ]);
    schema.nodeFromJSON(doc).check();
    expect(manager.parse(once)).toEqual(doc);
    expect(roundTrip(once)).toBe(once);
  });

  test.each<[string, string[]]>([
    ["1. a\n continued", ["a\ncontinued"]],
    ["1. a\n   continued", ["a\n continued"]],
    ["1. a\nlazy continuation", ["a\nlazy continuation"]],
    ["1. a\n\n   second\n   continued", ["a", "second\ncontinued"]],
    ["1. \n continued", ["continued"]],
    ["1. a\n   ---", ["a\n ---"]],
  ])("preserves continuation paragraph parsing: %#", (markdown, paragraphs) => {
    expect(manager.parse(markdown).content?.[0]?.content?.[0]?.content).toEqual(
      paragraphs.map(textParagraph)
    );
  });

  test.each([
    ["1. a\n\n   para\n\n   x\n   y", "paragraph"],
    ["1. a\n\n       indented code", "codeBlock"],
  ])("keeps later blocks of a numbered item stable: %#", (markdown, type) => {
    const doc = manager.parse(markdown);
    const once = manager.serialize(doc);

    expect(doc.content?.[0]?.content?.[0]?.content?.at(-1)?.type).toBe(type);
    expect(roundTrip(once)).toBe(once);
    expect(manager.parse(once)).toEqual(doc);
  });

  test.each([
    ["1. A. Smith wrote", "orderedList", "A. Smith wrote"],
    ["- e. coli bacteria", "bulletList", "e. coli bacteria"],
    ["- a) option", "bulletList", "a) option"],
    ["1. I. Overview", "orderedList", "I. Overview"],
    ["- 2024. was a year", "bulletList", "2024. was a year"],
    ["1. 2. foo", "orderedList", "2. foo"],
    ["- 1. child", "bulletList", "1. child"],
  ])(
    "keeps same-line markers as paragraph text: %#",
    (markdown, type, text) => {
      const doc = manager.parse(markdown);

      expect(doc).toEqual({
        content: [
          {
            content: [
              {
                content: [
                  { content: [{ text, type: "text" }], type: "paragraph" },
                ],
                type: "listItem",
              },
            ],
            type,
          },
        ],
        type: "doc",
      });
      schema.nodeFromJSON(doc).check();
      expect(manager.parse(manager.serialize(doc))).toEqual(doc);
    }
  );

  test.each([
    "a. one\nb. two",
    "A. one\nB. two",
    "i. one\nii. two",
    "I. one\nII. two",
    "e. five\nf. six",
    "IV. four\nV. five",
    "3. three\n4. four\n   i. nested",
    "1. one\n\n   second paragraph\n2. two",
    "1. one\n   - [ ] task\n2. two",
  ])("keeps ordered list markers and content: %#", (markdown) => {
    expect(roundTrip(markdown)).toBe(markdown);
  });

  test.each([
    ["1. one\n2) two", "1. one\n2. two"],
    ["a) one\nb. two", "a. one\nb. two"],
    ["1.\n2. next", "1. \n2. next"],
    ["1. one\n\n2. two", "1. one\n2. two"],
    ["1) # Heading\n2. next", "1. # Heading\n2. next"],
  ])(
    "normalizes ordered lists without losing items: %#",
    (markdown, expected) => {
      const doc = manager.parse(markdown);

      expect(roundTrip(markdown)).toBe(expected);
      expect(manager.parse(expected)).toEqual(doc);
      expect(roundTrip(expected)).toBe(expected);
    }
  );

  test("keeps one list after Backspace deletes an emptied item", () => {
    const editor = new Editor({
      content: "1. one\n2. two\n3. three\n4. four\n5. five",
      contentType: "markdown",
      extensions: markdownExtensions(),
    });

    editor.view.updateState(
      editor.state.reconfigure({ plugins: editor.extensionManager.plugins })
    );

    let four = 0;

    editor.state.doc.descendants((node, pos) => {
      if (node.text === "four") {
        four = pos;
      }
    });

    editor
      .chain()
      .deleteRange({ from: four, to: four + 4 })
      .setTextSelection(four)
      .run();
    listHelpers.handleBackspace(editor, "listItem", ["orderedList"]);
    listHelpers.handleBackspace(editor, "listItem", ["orderedList"]);

    expect(editor.state.doc.child(0).childCount).toBe(4);
    expect(editor.getMarkdown().trimEnd()).toBe(
      "1. one\n2. two\n3. three\n4. five"
    );
  });

  test("keeps lists apart that an edit did not bring together", () => {
    const editor = new Editor({
      content: "- one\n\n* two\n\nend",
      contentType: "markdown",
      extensions: markdownExtensions(),
    });

    editor.view.updateState(
      editor.state.reconfigure({ plugins: editor.extensionManager.plugins })
    );
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, {
      text: "!",
      type: "text",
    });

    expect(editor.state.doc.child(1).type.name).toBe("bulletList");
    expect(
      normalizeMarkdown(editor.state, manager, "- one\n\n* two\n\nend?")
    ).toBe("- one\n\n- two\n\nend?");
  });

  test("drops empty paragraphs before a block that starts a list item", () => {
    const empty = { type: "paragraph" };

    const heading = {
      attrs: { level: 1 },
      content: [{ text: "Heading", type: "text" }],
      type: "heading",
    };

    expect(
      manager.serialize({
        content: [
          {
            content: [{ content: [empty, empty, heading], type: "listItem" }],
            type: "bulletList",
          },
        ],
        type: "doc",
      })
    ).toBe("- # Heading");
  });

  test("parses a deeply nested numbered outline in linear time", () => {
    const outline = Array.from(
      { length: 24 },
      (_, depth) => `${" ".repeat(3 * depth)}1. item ${depth}`
    ).join("\n");

    const start = performance.now();
    const doc = manager.parse(outline);

    expect(performance.now() - start).toBeLessThan(1000);

    const depth = (node?: JSONContent): number =>
      node?.type === "orderedList"
        ? 1 + depth(node.content?.[0]?.content?.at(-1))
        : 0;

    expect(depth(doc.content?.[0])).toBe(24);
  });

  test("table cells hold only paragraphs", () => {
    expect(schema.nodes["tableCell"]?.spec.content).toBe("paragraph+");
    expect(schema.nodes["tableHeader"]?.spec.content).toBe("paragraph+");
  });

  const details = `<details>
<summary>Logs &amp; &lt;output&gt;</summary>

- **Step** one

<details>
<summary>Nested</summary>

\`\`\`sh
bun test
\`\`\`

</details>

</details>

After`;

  test("reads and writes collapsible blocks as GitHub details", () => {
    const [block] = manager.parse(details).content ?? [];

    expect(block?.type).toBe("details");
    expect(block?.content?.[0]?.content).toEqual([
      { text: "Logs & <output>", type: "text" },
    ]);
    expect(block?.content?.[1]?.content?.[1]?.type).toBe("details");
    expect(roundTrip(details)).toBe(details);
    expect(
      roundTrip("<details open>\n<summary>Shown</summary>\nBody\n</details>")
    ).toBe("<details>\n<summary>Shown</summary>\n\nBody\n\n</details>");
  });

  test("ends a collapsible at its own closing tag, not one in code or a list", () => {
    const markdown = [
      "- item",
      "",
      "  <details>",
      "  <summary>Example</summary>",
      "",
      "  First",
      "",
      "  ```html",
      "  </details>",
      "  ```",
      "",
      "  Last",
      "",
      "  </details>",
      "",
      "After",
    ].join("\n");

    const doc = manager.parse(markdown);

    expect(() => {
      schema.nodeFromJSON(doc).check();
    }).not.toThrow();
    expect(doc.content?.at(-1)).toMatchObject({ type: "paragraph" });
    expect(roundTrip(roundTrip(markdown))).toBe(roundTrip(markdown));
  });

  test("keeps a collapsible summary as plain text", () => {
    const summary = {
      content: [{ marks: [{ type: "bold" }], text: "Bold", type: "text" }],
      type: "detailsSummary",
    };

    expect(() => {
      schema.nodeFromJSON(summary).check();
    }).toThrow();
  });

  test.each([
    "<details>\nNo summary\n</details>",
    "<details>\n<summary>Unclosed</summary>\n\nBody",
    ":::detailsContent\nStray\n:::",
  ])("keeps incomplete details markup as text: %#", (markdown) => {
    const types = (manager.parse(markdown).content ?? []).map(
      (node) => node.type
    );

    expect(types.length).toBeGreaterThan(0);
    expect(types.every((type) => type === "paragraph")).toBe(true);
    expect(roundTrip(roundTrip(markdown))).toBe(roundTrip(markdown));
  });

  test("keeps <br> outside table cells as literal text", () => {
    const once = roundTrip("First line<br>Second line");

    expect(manager.parse(once).content?.[0]?.content).toEqual([
      { text: "First line<br>Second line", type: "text" },
    ]);
    expect(roundTrip(once)).toBe(once);
  });
});

describe("media HTML", () => {
  test("keeps a document with media unchanged", () => {
    expect(roundTrip(media)).toBe(media);
  });

  test.each([
    [
      `<img width=200 alt='A "quoted" <b>' src="/files/a?x=1&amp;y=2" style="x">`,
      `<img src="/files/a?x=1&amp;y=2" alt="A &quot;quoted&quot; &lt;b&gt;" width="200">`,
    ],
    [
      `<img src="/files/a" width="200"/>`,
      `<img src="/files/a" alt="" width="200">`,
    ],
    [`<IMG SRC="https://example.com/a.png">`, "![](https://example.com/a.png)"],
    [`<img src="/files/a" width="0">`, "![](/files/a)"],
    [`<img src="/files/a" alt="a]b">`, String.raw`![a\]b](/files/a)`],
    [String.raw`<img src="/files/a" alt="end\">`, "![end](/files/a)"],
    [`<img src="/files/a b(1).png" alt="">`, "![](/files/a%20b%281%29.png)"],
    ["![a](</files/a b>)", "![a](/files/a%20b)"],
    [
      String.raw`![a](/files/a "say \"hi\"")`,
      String.raw`![a](/files/a "say \"hi\"")`,
    ],
    [`<img src="/files/a" width="100000">`, "![](/files/a)"],
    [`<img src="/files/a" width="50%">`, "![](/files/a)"],
    [
      `<video src="/files/v" autoplay loop width="480" height="270"></video>`,
      `<video src="/files/v" controls width="480"></video>`,
    ],
    [
      `<video src="/files/v"></video>`,
      `<video src="/files/v" controls></video>`,
    ],
    [
      `<audio src="/files/a" width="300" autoplay></audio>`,
      `<audio src="/files/a" controls></audio>`,
    ],
  ])("normalizes %j", (markdown, expected) => {
    expect(roundTrip(markdown)).toBe(expected);
    expect(roundTrip(expected)).toBe(expected);
  });

  test("parses only allowlisted attributes", () => {
    expect(
      manager.parse(`<img src="/files/a" alt="A" width="200" onerror="x()">`)
        .content
    ).toEqual([
      { attrs: { alt: "A", src: "/files/a", width: 200 }, type: "image" },
    ]);
    expect(manager.parse(`<video src="/files/v" width="9">`).content).toEqual([
      { attrs: { src: "/files/v", width: 9 }, type: "video" },
    ]);
  });

  test("keeps a media line inside a list item", () => {
    const markdown = `- <img src="/files/a" alt="" width="100">`;

    expect(roundTrip(markdown)).toBe(markdown);
  });

  test.each([
    `<img src="javascript:alert(1)">`,
    `<img src="data:image/png;base64,AAAA">`,
    `<img src="//evil.example/a.png">`,
    `<video src="vbscript:x" controls></video>`,
    `<img src=" javascript:alert(1)">`,
    `<img src="/files/a" alt="x" onerror="alert(1)" <b>`,
    `<iframe src="/files/a"></iframe>`,
    `<script src="/files/a"></script>`,
    `<object data="/files/a"></object>`,
    `Inline <img src="/files/a" width="10"> image`,
    "![x](javascript:window.__pwned=1)",
    "![x](JavaScript:alert(1))",
    "![x](data:image/png;base64,AAAA)",
    "![x](vbscript:x)",
    "![x](//evil.example/a.png)",
    "Text ![x](javascript:x) more",
    String.raw`![x](/\evil.test/a.png)`,
    String.raw`<img src="/\evil.test/a.png">`,
    `<img src="/\t/evil.test/a.png">`,
    `<img src="/files/a\u0000">`,
  ])("keeps %j inert", (markdown) => {
    const types = new Set<string>();

    const collect = (nodes: JSONContent[] = []) => {
      for (const node of nodes) {
        types.add(node.type ?? "");
        collect(node.content);
      }
    };

    collect(manager.parse(markdown).content);

    expect([...types].filter((type) => type !== "text")).toEqual(["paragraph"]);
    expect(roundTrip(roundTrip(markdown))).toBe(roundTrip(markdown));
  });
});

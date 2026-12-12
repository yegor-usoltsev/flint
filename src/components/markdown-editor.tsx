import { useQueryClient } from "@tanstack/react-query";
import { Extension, InputRule } from "@tiptap/core";
import type { Editor } from "@tiptap/core";
import { Placeholder } from "@tiptap/extensions";
import { NodeSelection } from "@tiptap/pm/state";
import type { Selection } from "@tiptap/pm/state";
import { CellSelection } from "@tiptap/pm/tables";
import {
  EditorContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
  useEditorState,
} from "@tiptap/react";
import type { ReactNodeViewProps } from "@tiptap/react";
import { BubbleMenu } from "@tiptap/react/menus";
import { cn } from "cn";
import {
  BoldIcon,
  CodeIcon,
  ItalicIcon,
  LinkIcon,
  StrikethroughIcon,
} from "lucide-react";
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { ReactNode, Ref, RefObject, SyntheticEvent } from "react";
// oxlint-disable-next-line react-doctor/no-flush-sync -- A keyboard submit reads text from the last render, so held text must render before it runs.
import { flushSync } from "react-dom";

import { codeBlockView as CodeBlockView } from "~/components/code-block-node";
import {
  createUploadTarget,
  endOf,
  uploadInto,
  uploadIntoText,
  Uploads,
} from "~/components/editor-uploads";
import type {
  DraftRef,
  UploadState,
  UploadTarget,
  Uploader,
} from "~/components/editor-uploads";
import { MarkdownFrame, useIssueKeys } from "~/components/markdown-view";
import { IssueChip, PageChip } from "~/components/mention-chip";
import { useMentionMenu } from "~/components/mention-menu";
import { BlockKeys, useSlashMenu } from "~/components/slash-menu";
import { TableKeys, useTableMenu } from "~/components/table-menu";
import type { AttachmentOwner } from "~/lib/attachment-owner";
import { lowlight } from "~/lib/code-languages";
import { panelShown } from "~/lib/issue-panel";
import { isSafeUrl, markdownExtensions } from "~/lib/markdown";
import {
  createChangeGate,
  createThrottle,
  normalizeMarkdown,
  withoutTrailingLines,
  replaceMarkdown,
} from "~/lib/markdown-changes";
import {
  IssueMention,
  issueKeyPattern,
  Mentions,
  mentionsKey,
  PageMention,
} from "~/lib/markdown-mentions";
import { uploadFile } from "~/lib/uploads";
import { holdEdits } from "~/lib/use-draft";

const TaskShortcut = Extension.create({
  addInputRules: () => [
    new InputRule({
      find: /^\[(?<mark>[ xX]?)\]\s$/u,
      handler: ({ chain, match, range, state }) => {
        if (state.selection.$from.node(-1).type.name === "listItem") {
          chain()
            .deleteRange(range)
            .toggleTaskList()
            .updateAttributes("taskItem", {
              checked: /x/iu.test(match.groups?.["mark"] ?? ""),
            })
            .run();
        }
      },
    }),
  ],
  name: "taskShortcut",
});

const BubbleButton = ({
  active,
  children,
  label,
  onClick,
}: {
  active: boolean;
  children: ReactNode;
  label: string;
  onClick: () => void;
}) => (
  <button
    aria-label={label}
    aria-pressed={active}
    className="text-muted-foreground hover:bg-accent hover:text-foreground aria-pressed:text-foreground aria-pressed:bg-accent focus-visible:ring-ring flex size-7 items-center justify-center rounded-md outline-none focus-visible:ring-2 [&_svg]:size-3.5"
    onClick={onClick}
    onMouseDown={(event) => {
      event.preventDefault();
    }}
    type="button"
  >
    {children}
  </button>
);

const formatsText = (selection: Selection) =>
  !(selection instanceof CellSelection || selection instanceof NodeSelection);

const Bubble = ({ editor }: { editor: Editor }) => {
  const [linking, setLinking] = useState<string | null>(null);

  const marks = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      bold: current.isActive("bold"),
      code: current.isActive("code"),
      italic: current.isActive("italic"),
      link: current.isActive("link"),
      strike: current.isActive("strike"),
    }),
  });

  const chain = () => editor.chain().focus();

  return (
    <BubbleMenu
      className="bg-popover ring-foreground/10 flex items-center gap-0.5 rounded-lg p-1 shadow-md ring-1"
      editor={editor}
      options={{
        onHide: () => {
          setLinking(null);
        },
        placement: "top",
      }}
      shouldShow={({ editor: current, from, state, to }) =>
        current.isEditable &&
        from !== to &&
        !current.isActive("codeBlock") &&
        formatsText(state.selection)
      }
    >
      {linking === null ? (
        <>
          <BubbleButton
            active={marks.bold}
            label="Bold"
            onClick={() => {
              chain().toggleBold().run();
            }}
          >
            <BoldIcon />
          </BubbleButton>
          <BubbleButton
            active={marks.italic}
            label="Italic"
            onClick={() => {
              chain().toggleItalic().run();
            }}
          >
            <ItalicIcon />
          </BubbleButton>
          <BubbleButton
            active={marks.strike}
            label="Strikethrough"
            onClick={() => {
              chain().toggleStrike().run();
            }}
          >
            <StrikethroughIcon />
          </BubbleButton>
          <BubbleButton
            active={marks.code}
            label="Code"
            onClick={() => {
              chain().toggleCode().run();
            }}
          >
            <CodeIcon />
          </BubbleButton>
          <BubbleButton
            active={marks.link}
            label="Link"
            onClick={() => {
              setLinking(String(editor.getAttributes("link")["href"] ?? ""));
            }}
          >
            <LinkIcon />
          </BubbleButton>
        </>
      ) : (
        <input
          aria-label="Link URL"
          autoFocus
          className="h-7 w-64 bg-transparent px-2 outline-none"
          onChange={(event) => {
            setLinking(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) {
              return;
            }

            if (event.key === "Enter") {
              event.preventDefault();

              const href = linking.trim();

              if (href === "") {
                chain().extendMarkRange("link").unsetLink().run();
              } else if (isSafeUrl(href) || !href.includes(":")) {
                chain()
                  .extendMarkRange("link")
                  .setLink({
                    href: /^[\w.-]+\.\w{2,}/u.test(href)
                      ? `https://${href}`
                      : href,
                  })
                  .run();
              }

              setLinking(null);
            } else if (event.key === "Escape") {
              event.preventDefault();
              setLinking(null);
              editor.commands.focus();
            }
          }}
          placeholder="Paste a link and press Enter"
          value={linking}
        />
      )}
    </BubbleMenu>
  );
};

const codeBlockView = ReactNodeViewRenderer(CodeBlockView);

const normalized = (editor: Editor, markdown: string) =>
  editor.markdown === undefined
    ? markdown
    : normalizeMarkdown(editor.state, editor.markdown, markdown);

const throttleDelay = 250;

const largeDocument = 20_000;

export interface MarkdownEditorHandle {
  focus: () => void;
  upload: (files: File[]) => void;
}

const SourceArea = ({
  autoFocus,
  editable,
  label,
  onCancel,
  onChange,
  onFiles,
  onFocus,
  onSubmit,
  placeholder,
  ref,
  value,
}: {
  autoFocus: boolean;
  editable: boolean;
  label: string;
  onCancel?: () => void;
  onChange: (text: string) => void;
  onFiles?: (files: File[]) => void;
  onFocus: () => void;
  onSubmit?: () => void;
  placeholder?: string;
  ref: Ref<HTMLTextAreaElement>;
  value: string;
}) => {
  const takeFiles = (event: SyntheticEvent, data: DataTransfer) => {
    if (onFiles !== undefined && data.files.length > 0) {
      event.preventDefault();
      onFiles([...data.files]);
    }
  };

  return (
    <textarea
      aria-label={`${label} (Markdown)`}
      autoFocus={autoFocus}
      className="placeholder:text-muted-foreground block field-sizing-content min-h-24 w-full resize-none bg-transparent font-mono text-base leading-6 outline-none md:text-xs md:leading-5"
      onChange={(event) => {
        onChange(event.target.value);
      }}
      onDrop={(event) => {
        takeFiles(event, event.dataTransfer);
      }}
      onFocus={onFocus}
      onKeyDown={(event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          onSubmit?.();
        } else if (event.key === "Escape") {
          onCancel?.();
          // oxlint-disable-next-line github/no-blur -- Escape leaves the text field, so single-key shortcuts work next.
          event.currentTarget.blur();
        }
      }}
      onPaste={(event) => {
        takeFiles(event, event.clipboardData);
      }}
      placeholder={placeholder}
      readOnly={!editable}
      ref={ref}
      value={value}
    />
  );
};

const useUploader = (
  uploadTo: AttachmentOwner | undefined
): Uploader | null => {
  const queryClient = useQueryClient();

  if (uploadTo === undefined) {
    return null;
  }

  return async (file, onProgress) => {
    const attachment = await uploadFile(uploadTo, file, onProgress);

    void queryClient.invalidateQueries({ queryKey: ["attachments"] });

    return attachment;
  };
};

const useUploadTarget = (
  uploadTo: AttachmentOwner | undefined,
  state: RefObject<UploadState>
) => {
  const upload = useUploader(uploadTo);

  return upload === null ? null : createUploadTarget(upload, state);
};

const EditorSurface = ({
  attachments,
  editor,
  hidden,
}: {
  attachments?: AttachmentOwner;
  editor: Editor;
  hidden: boolean;
}) => {
  const table = useTableMenu(editor);

  return (
    <>
      <MarkdownFrame
        attachments={attachments}
        hidden={hidden}
        onContextMenu={table.handleContextMenu}
      >
        <EditorContent editor={editor} />
      </MarkdownFrame>
      {table.menu}
    </>
  );
};

const issueChipView = ReactNodeViewRenderer(
  ({ node }: ReactNodeViewProps) => (
    <NodeViewWrapper as="span">
      <IssueChip issueKey={String(node.attrs["key"] ?? "")} />
    </NodeViewWrapper>
  ),
  {
    as: "span",
    stopEvent: ({ event }) => event.type === "mousedown" && panelShown(),
  }
);

const pageChipView = ReactNodeViewRenderer(
  ({ node }: ReactNodeViewProps) => (
    <NodeViewWrapper as="span">
      <PageChip
        href={String(node.attrs["href"] ?? "")}
        label={String(node.attrs["label"] ?? "")}
      />
    </NodeViewWrapper>
  ),
  { as: "span" }
);

const useChanges = (
  value: string,
  draftKey: string | undefined,
  live: RefObject<Pick<UploadState, "onChange" | "source">>
) => {
  // oxlint-disable-next-line react/hook-use-state -- The gate is created once and never replaced.
  const [gate] = useState(() => createChangeGate(value));
  // oxlint-disable-next-line react/hook-use-state -- The throttle is created once and never replaced.
  const [throttle] = useState(() => createThrottle(throttleDelay));

  useEffect(() => {
    const release =
      draftKey === undefined ? null : holdEdits(draftKey, throttle.flush);

    return () => {
      throttle.flush();
      release?.();
    };
  }, [draftKey, throttle]);

  const emit = (editor: Editor) => {
    if (live.current.source) {
      return;
    }

    throttle.run(() => {
      if (editor.isDestroyed) {
        return;
      }

      const text = gate.change(
        withoutTrailingLines(editor.getMarkdown()),
        (markdown) => normalized(editor, markdown)
      );

      if (text !== null) {
        live.current.onChange?.(text);
      }
    }, editor.state.doc.content.size > largeDocument);
  };

  return { emit, gate, throttle };
};

export interface MarkdownEditorProps {
  attachments?: AttachmentOwner | null;
  autoFocus?: boolean;
  checkable?: boolean;
  className?: string;
  draft?: DraftRef;
  editable?: boolean;
  focusHint?: string;
  label: string;
  onCancel?: () => void;
  onChange?: (markdown: string) => void;
  onSubmit?: () => void;
  placeholder?: string;
  ref?: Ref<MarkdownEditorHandle>;
  source?: boolean;
  uploadTo?: AttachmentOwner;
  value: string;
}

export const MarkdownEditor = ({
  attachments,
  autoFocus = false,
  checkable = false,
  className,
  draft,
  editable = true,
  focusHint,
  label,
  onCancel,
  onChange,
  onSubmit,
  placeholder,
  ref,
  source = false,
  uploadTo,
  value,
}: MarkdownEditorProps) => {
  const keys = useIssueKeys();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);

  const live = useRef<
    UploadState & {
      checkable: boolean;
      focused: boolean;
      onCancel?: () => void;
      onSubmit?: () => void;
      pattern: RegExp | null;
      target: UploadTarget | null;
    }
  >({
    checkable,
    draft,
    onCancel,
    onChange,
    onSubmit,
    source,
    value,
    focused: false,
    pattern: null,
    target: null,
  });

  const target = useUploadTarget(uploadTo, live);
  const { emit, gate, throttle } = useChanges(value, draft?.key, live);

  useLayoutEffect(() => {
    Object.assign(live.current, {
      checkable,
      draft,
      onCancel,
      onChange,
      onSubmit,
      source,
      target,
      value,
    });
  });

  const pick = (accept: string) => {
    const input = filePicker.current;

    if (input === null || live.current.target === null) {
      return false;
    }

    input.accept = accept;
    input.click();

    return true;
  };

  const slashMenu = useSlashMenu({
    pick,
    uploads: () => live.current.target !== null,
  });

  const mentionMenu = useMentionMenu();

  const editor = useEditor({
    editable,
    autofocus: autoFocus && !source ? "end" : false,
    content: value,
    contentType: "markdown",
    editorProps: {
      attributes: { "aria-label": label, class: "markdown" },
      handleKeyDown: (view, event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          flushSync(throttle.flush);
          live.current.onSubmit?.();

          return live.current.onSubmit !== undefined;
        }

        if (event.key !== "Escape") {
          return false;
        }

        if (slashMenu.isOpen() || mentionMenu.isOpen()) {
          event.stopPropagation();
        } else {
          throttle.flush();
          live.current.onCancel?.();
          // oxlint-disable-next-line github/no-blur -- Escape leaves the text field, so single-key shortcuts work next.
          view.dom.blur();
        }

        return false;
      },
    },
    extensions: [
      // oxlint-disable-next-line react/refs -- Tiptap calls this on a checkbox click, not during render.
      ...markdownExtensions({
        codeBlockView,
        lowlight,
        onReadOnlyChecked: () => live.current.checkable,
      }),
      // oxlint-disable-next-line react/refs -- The shortcut opens the file picker on a key press, not during render.
      BlockKeys.configure({ pick }),
      TableKeys,
      Placeholder.configure({
        placeholder: ({ editor: current }) =>
          current.isFocused && focusHint !== undefined
            ? `${placeholder ?? ""} ${focusHint}`.trim()
            : (placeholder ?? ""),
      }),
      TaskShortcut,
      // oxlint-disable-next-line react/refs -- The plugin reads the upload target on paste or drop, not during render.
      Uploads.configure({ target: () => live.current.target }),
      IssueMention.configure({ view: issueChipView }),
      PageMention.configure({ view: pageChipView }),
      // oxlint-disable-next-line react/refs -- The plugin reads the pattern after a transaction, not during render.
      Mentions.configure({ pattern: () => live.current.pattern }),
      slashMenu.extension,
      mentionMenu.extension,
    ],
    immediatelyRender: true,
    onBlur: () => {
      throttle.flush();
    },
    onFocus: () => {
      live.current.focused = true;
    },
    onUpdate: ({ editor: current }) => {
      emit(current);
    },
    shouldRerenderOnTransaction: false,
  });

  const uploadToSource = (files: File[]) => {
    const { focused, target: current, value: text } = live.current;

    if (current !== null) {
      const caret = focused ? textarea.current?.selectionEnd : undefined;

      uploadIntoText(files, caret ?? text.length, current);
    }
  };

  useImperativeHandle(ref, () => ({
    focus: () => {
      if (source) {
        textarea.current?.focus();
      } else {
        editor.commands.focus("end");
      }
    },
    upload: (files) => {
      if (source) {
        uploadToSource(files);
      } else if (live.current.target !== null) {
        uploadInto(
          editor,
          files,
          live.current.focused ? editor.state.selection.to : endOf(editor),
          live.current.target
        );
      }
    },
  }));

  useEffect(() => {
    if (!source && value !== gate.emitted()) {
      gate.load(value);

      // Content with chips creates React node views, which cannot render synchronously inside an effect.
      queueMicrotask(() => {
        if (
          !editor.isDestroyed &&
          editor.markdown !== undefined &&
          withoutTrailingLines(editor.getMarkdown()) !==
            normalized(editor, value)
        ) {
          editor.view.dispatch(
            replaceMarkdown(
              editor.state,
              editor.markdown,
              value,
              live.current.pattern
            )
          );
        }
      });
    }
  }, [editor, gate, source, value]);

  const shownSource = useRef(source);

  useEffect(() => {
    if (source) {
      throttle.flush();
    }

    if (shownSource.current !== source && editable) {
      if (source) {
        textarea.current?.focus();
      } else {
        queueMicrotask(() => {
          editor.commands.focus("end");
        });
      }
    }

    shownSource.current = source;
  }, [editable, editor, source, throttle]);

  useEffect(() => {
    editor.setEditable(editable, false);
  }, [editor, editable]);

  useEffect(() => {
    live.current.pattern = issueKeyPattern(keys === "" ? [] : keys.split(" "));

    queueMicrotask(() => {
      if (!editor.isDestroyed) {
        editor.view.dispatch(editor.state.tr.setMeta(mentionsKey, true));
      }
    });
  }, [editor, keys]);

  return (
    <div className={cn("relative min-w-0", className)}>
      {source ? (
        <SourceArea
          autoFocus={autoFocus}
          editable={editable}
          label={label}
          onCancel={onCancel}
          onChange={(text) => {
            live.current.value = text;
            onChange?.(text);
          }}
          onFiles={target === null ? undefined : uploadToSource}
          onFocus={() => {
            live.current.focused = true;
          }}
          onSubmit={onSubmit}
          placeholder={placeholder}
          ref={textarea}
          value={value}
        />
      ) : null}
      <EditorSurface
        attachments={
          attachments === null ? undefined : (attachments ?? uploadTo)
        }
        editor={editor}
        hidden={source}
      />
      {editable && target !== null ? (
        <input
          aria-hidden
          className="hidden"
          multiple
          onChange={(event) => {
            const picked = [...(event.target.files ?? [])];

            event.target.value = "";
            uploadInto(
              editor,
              picked,
              editor.state.selection.to,
              live.current.target ?? target
            );
          }}
          ref={filePicker}
          tabIndex={-1}
          type="file"
        />
      ) : null}
      {editable && !source ? <Bubble editor={editor} /> : null}
      {slashMenu.menu}
      {mentionMenu.menu}
    </div>
  );
};

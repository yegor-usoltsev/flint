import type { Range } from "@tiptap/core";
import type { EditorState } from "@tiptap/pm/state";

// Tiptap compares only listed characters, so allowTrigger checks the prefix itself.
export const allowedPrefixes = null;

const afterWhitespace = (state: EditorState, from: number) => {
  const before = state.doc.resolve(from).nodeBefore;

  return before?.isText !== true || /\s$/u.test(before.text ?? "");
};

export const allowTrigger = ({
  range,
  state,
}: {
  range: Range;
  state: EditorState;
}) => {
  const $from = state.doc.resolve(range.from);
  const marks = state.doc.nodeAt(range.from)?.marks ?? [];

  return (
    afterWhitespace(state, range.from) &&
    $from.parent.type.spec.code !== true &&
    $from.parent.type.spec.content !== "text*" &&
    !marks.some(
      (mark) => mark.type.spec.code === true || mark.type.name === "link"
    )
  );
};

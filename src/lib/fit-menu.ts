import type { SuggestionOptions } from "@tiptap/suggestion";

export interface Box {
  bottom: number;
  left: number;
  right: number;
  top: number;
}

export const visibleBox = (): Box => {
  const viewport = window.visualViewport;

  return viewport === null
    ? {
        bottom: window.innerHeight,
        left: 0,
        right: window.innerWidth,
        top: 0,
      }
    : {
        bottom: viewport.pageTop - window.scrollY + viewport.height,
        left: viewport.pageLeft - window.scrollX,
        right: viewport.pageLeft - window.scrollX + viewport.width,
        top: viewport.pageTop - window.scrollY,
      };
};

export const fitMenu = ({
  anchor,
  gap,
  height,
  padding,
  view,
  width,
}: {
  anchor: Box;
  gap: number;
  height: number;
  padding: number;
  view: Box;
  width: number;
}) => {
  const below = view.bottom - padding - gap - anchor.bottom;
  const above = anchor.top - gap - padding - view.top;
  const down = height <= below || below >= above;
  const maxHeight = Math.max(0, Math.min(height, down ? below : above));

  return {
    left: Math.max(
      view.left + padding,
      Math.min(anchor.left, view.right - padding - width)
    ),
    maxHeight,
    top: down ? anchor.bottom + gap : anchor.top - gap - maxHeight,
  };
};

export const keepInList = ({
  itemBottom,
  itemTop,
  scrollTop,
  viewHeight,
}: {
  itemBottom: number;
  itemTop: number;
  scrollTop: number;
  viewHeight: number;
}) => {
  if (itemTop < scrollTop) {
    return itemTop;
  }

  return Math.max(scrollTop, itemBottom - viewHeight);
};

type Middleware = NonNullable<
  NonNullable<SuggestionOptions["floatingUi"]>["middleware"]
>[number];

export const menuHeight = 320;

const fitVisibleArea: Middleware = {
  fn: ({ elements, rects }) => {
    const anchor = elements.reference.getBoundingClientRect();
    const list = elements.floating.firstElementChild;

    const fit = fitMenu({
      anchor,
      gap: 4,
      height: Math.min(menuHeight, list?.scrollHeight ?? menuHeight),
      padding: 8,
      view: visibleBox(),
      width: rects.floating.width,
    });

    elements.floating.style.setProperty(
      "--suggestion-height",
      `${fit.maxHeight}px`
    );

    return {
      x: fit.left + rects.reference.x - anchor.left,
      y: fit.top + rects.reference.y - anchor.top,
    };
  },
  name: "fitVisibleArea",
};

export const suggestionPosition: Pick<
  SuggestionOptions,
  "flip" | "floatingUi"
> = {
  flip: false,
  floatingUi: { middleware: [fitVisibleArea], strategy: "fixed" },
};

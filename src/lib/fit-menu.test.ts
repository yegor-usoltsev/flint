import { expect, test } from "bun:test";

import { fitMenu, keepInList } from "~/lib/fit-menu";

const view = { bottom: 300, left: 0, right: 375, top: 0 };

const fit = (anchorTop: number, height = 320, anchorLeft = 16) =>
  fitMenu({
    height,
    view,
    anchor: {
      bottom: anchorTop + 20,
      left: anchorLeft,
      right: anchorLeft + 2,
      top: anchorTop,
    },
    gap: 4,
    padding: 8,
    width: 224,
  });

test("a menu that fits below the caret opens below at its full height", () => {
  expect(fit(40, 120)).toEqual({ left: 16, maxHeight: 120, top: 64 });
});

test("a menu for a low caret opens above and shrinks to stay below the top of the visible area", () => {
  const menu = fit(250);

  expect(menu).toEqual({ left: 16, maxHeight: 238, top: 8 });
});

test("a menu between the visible top and the keyboard takes the roomier side", () => {
  expect(fit(100).maxHeight).toBe(168);
  expect(fit(100).top).toBe(124);
  expect(fit(180).top).toBe(8);
});

test("the visible area follows a scrolled visual viewport", () => {
  const menu = fitMenu({
    anchor: { bottom: 870, left: 16, right: 18, top: 850 },
    gap: 4,
    height: 320,
    padding: 8,
    view: { bottom: 900, left: 0, right: 375, top: 600 },
    width: 224,
  });

  expect(menu.top).toBe(608);
  expect(menu.maxHeight).toBe(238);
});

test("a menu near the right edge moves left to stay on screen", () => {
  expect(fit(40, 120, 300).left).toBe(143);
});

test("no room leaves a zero height rather than a negative one", () => {
  expect(
    fitMenu({
      anchor: { bottom: 12, left: 0, right: 0, top: 0 },
      gap: 4,
      height: 320,
      padding: 8,
      view: { bottom: 20, left: 0, right: 375, top: 0 },
      width: 224,
    }).maxHeight
  ).toBe(0);
});

test("the selected row scrolls only as far as the list needs", () => {
  const list = { scrollTop: 100, viewHeight: 200 };

  expect(keepInList({ ...list, itemBottom: 140, itemTop: 108 })).toBe(100);
  expect(keepInList({ ...list, itemBottom: 82, itemTop: 50 })).toBe(50);
  expect(keepInList({ ...list, itemBottom: 340, itemTop: 308 })).toBe(140);
});

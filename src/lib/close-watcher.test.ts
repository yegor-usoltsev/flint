import { expect, test } from "bun:test";

import { backCloseWatcher, watchClose } from "~/lib/close-watcher";

const android =
  "Mozilla/5.0 (Linux; Android 17; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36";

const safari =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1";

const desktopChrome =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";

const noop = () => {};

interface Entry {
  close: () => void;
  destroyed: boolean;
}

const stack: Entry[] = [];

class FakeWatcher {
  entry: Entry = { close: noop, destroyed: false };

  constructor() {
    stack.push(this.entry);
  }

  addEventListener(_type: "close", listener: () => void) {
    this.entry.close = listener;
  }

  destroy() {
    this.entry.destroyed = true;
  }
}

const back = () => {
  const top = stack.findLast((entry) => !entry.destroyed);

  if (top !== undefined) {
    top.destroyed = true;
    top.close();
  }

  return top !== undefined;
};

test("only Chrome on Android gets Back handling, so Escape on desktop keeps its own path", () => {
  const scope = (userAgent: string, CloseWatcher?: typeof FakeWatcher) => ({
    CloseWatcher,
    navigator: { userAgent },
  });

  expect(backCloseWatcher(scope(android, FakeWatcher))).toBe(FakeWatcher);
  expect(backCloseWatcher(scope(desktopChrome, FakeWatcher))).toBeUndefined();
  expect(backCloseWatcher(scope(safari))).toBeUndefined();
  expect(backCloseWatcher(scope(android))).toBeUndefined();
});

test("without CloseWatcher nothing is registered", () => {
  stack.length = 0;
  watchClose(undefined, noop)();

  expect(stack).toEqual([]);
});

test("Back closes the newest layer first, then its parent, then navigates", () => {
  stack.length = 0;

  const closed: string[] = [];

  const releaseDialog = watchClose(FakeWatcher, () => {
    closed.push("dialog");
  });

  const releaseLightbox = watchClose(FakeWatcher, () => {
    closed.push("lightbox");
  });

  expect(back()).toBe(true);
  releaseLightbox();
  expect(closed).toEqual(["lightbox"]);

  expect(back()).toBe(true);
  releaseDialog();
  expect(closed).toEqual(["lightbox", "dialog"]);

  expect(back()).toBe(false);
});

test("a layer closed another way releases its watcher, so Back skips it", () => {
  stack.length = 0;

  const closed: string[] = [];

  watchClose(FakeWatcher, () => {
    closed.push("menu");
  });

  const releaseSubmenu = watchClose(FakeWatcher, () => {
    closed.push("submenu");
  });

  releaseSubmenu();
  back();

  expect(closed).toEqual(["menu"]);
});

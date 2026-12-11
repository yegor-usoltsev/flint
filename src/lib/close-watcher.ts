import { createContext, use, useEffect, useEffectEvent } from "react";
import type { RefObject } from "react";

export const LayerActions = createContext<RefObject<{
  close: () => void;
} | null> | null>(null);

interface Watcher {
  addEventListener: (type: "close", listener: () => void) => void;
  destroy: () => void;
}

type WatcherClass = new () => Watcher;

interface Scope {
  CloseWatcher?: WatcherClass;
  navigator: { userAgent: string };
}

export const backCloseWatcher = (scope: Scope) =>
  /\bAndroid\b/u.test(scope.navigator.userAgent)
    ? scope.CloseWatcher
    : undefined;

export const watchClose = (
  CloseWatcher: WatcherClass | undefined,
  close: () => void
) => {
  const watcher = CloseWatcher === undefined ? undefined : new CloseWatcher();

  watcher?.addEventListener("close", close);

  return () => {
    watcher?.destroy();
  };
};

export const useCloseOnBack = (open: boolean, onClose?: () => void) => {
  const actions = use(LayerActions);

  const close = useEffectEvent(() => {
    if (onClose === undefined) {
      actions?.current?.close();
    } else {
      onClose();
    }
  });

  useEffect(
    () => watchClose(open ? backCloseWatcher(window) : undefined, close),
    [open]
  );
};

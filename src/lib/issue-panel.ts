import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import type { MouseEvent } from "react";

import {
  findIssue,
  findIssueByKey,
  focusedId,
  hasRows,
  moveFocus,
  rowOrder,
} from "~/lib/issue-focus";
import { rootRem } from "~/lib/rem";

export const panelMin = (rem = rootRem()) => 26.25 * rem;
export const listMin = (rem = rootRem()) => 32.5 * rem;
const wideList = (rem: number) => 60 * rem;
const panelByDefault = (rem: number) => 120 * rem;
const panelMaxShare = 0.65;
const defaultShare = 0.48;
const boardShare = 0.32;
const splitByDefault = 1800;
export const splitQuery = `(min-width: ${splitByDefault}px)`;

const openKey = "flint:issue-panel";
const widthKey = "flint:issue-panel-width";
const openingKey = "flint:issue-opening";

export type PanelScope = "list" | "wiki";

export const issueOpenings = ["panel", "page"] as const;

export type IssueOpening = (typeof issueOpenings)[number];

const knownOpenings = new Set<unknown>(issueOpenings);

const isOpening = (value: unknown): value is IssueOpening =>
  knownOpenings.has(value);

interface PanelState {
  available: boolean;
  fits: boolean;
  issue: string | null;
  open: boolean;
  opening: IssueOpening | null;
  pending: string | null;
  picked: boolean;
  roomy: boolean;
  scope: PanelScope;
  width: number | null;
}

let state: PanelState = {
  available: false,
  fits: false,
  issue: null,
  open: false,
  opening: null,
  pending: null,
  picked: false,
  roomy: false,
  scope: "list",
  width: null,
};

let loaded = false;
const listeners = new Set<() => void>();

const load = () => {
  if (loaded || typeof window === "undefined") {
    return;
  }

  loaded = true;

  const width = Number(localStorage.getItem(widthKey));
  const open = localStorage.getItem(openKey);
  const opening = localStorage.getItem(openingKey);

  state = {
    ...state,
    open: open === "true",
    opening: isOpening(opening) ? opening : null,
    width: Number.isFinite(width) && width > 0 ? width : null,
  };
};

const update = (patch: Partial<PanelState>) => {
  load();

  const replaces =
    "issue" in patch || "open" in patch || patch.available === false;

  const next = { ...state, ...(replaces && { pending: null }), ...patch };

  const sameView =
    next.available === state.available &&
    next.fits === state.fits &&
    next.issue === state.issue &&
    next.open === state.open;

  const sameRoom = next.roomy === state.roomy && next.pending === state.pending;

  const sameLayout =
    next.opening === state.opening &&
    next.picked === state.picked &&
    next.scope === state.scope &&
    next.width === state.width;

  if (sameView && sameLayout && sameRoom) {
    return;
  }

  state = next;

  for (const listener of listeners) {
    listener();
  }
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
};

const snapshot = () => {
  load();

  return state;
};

const serverState: PanelState = {
  available: false,
  fits: false,
  issue: null,
  open: false,
  opening: null,
  pending: null,
  picked: false,
  roomy: false,
  scope: "list",
  width: null,
};

export const usePanel = () =>
  useSyncExternalStore(subscribe, snapshot, () => serverState);

export const usePanelOpen = () =>
  useSyncExternalStore(
    subscribe,
    () => snapshot().open,
    () => false
  );

export const usePanelFits = () =>
  useSyncExternalStore(
    subscribe,
    () => snapshot().fits,
    () => false
  );

const wideEntries = new Map<string, boolean>();

export const useWideEntry = (entry: string | undefined) =>
  useSyncExternalStore(
    subscribe,
    () => {
      const key = entry ?? "";
      const known = wideEntries.get(key);

      if (known !== undefined) {
        return known;
      }

      const wide = matchMedia(splitQuery).matches;

      wideEntries.set(key, wide);

      return wide;
    },
    () => false
  );

export const usePanelShows = (key: string) =>
  useSyncExternalStore(
    subscribe,
    () => {
      const current = snapshot();

      return (
        current.open &&
        current.available &&
        (current.pending ?? current.issue) === key
      );
    },
    () => false
  );

export const panelShown = () => {
  const current = snapshot();

  return current.open && current.available;
};

export const panelAvailable = () => snapshot().available;

export const panelIssue = () => snapshot().issue;

export const clampWidth = (
  width: number | null,
  space: number,
  capList = true,
  rem = rootRem()
) => {
  const wide = capList && space >= panelByDefault(rem);
  const share = capList ? space * defaultShare : space * boardShare;
  const fallback = wide ? space - wideList(rem) : share;

  const most = wide
    ? Math.max(fallback, space * panelMaxShare)
    : space * panelMaxShare;

  return Math.round(
    Math.min(
      Math.max(width ?? fallback, panelMin(rem)),
      Math.max(panelMin(rem), Math.min(most, space - listMin(rem)))
    )
  );
};

export const setPanelWidth = (width: number | null) => {
  if (width === null) {
    localStorage.removeItem(widthKey);
  } else {
    localStorage.setItem(widthKey, String(width));
  }

  update({ width });
};

export const setPanelSpace = (
  space: number,
  enabled: boolean,
  rem = rootRem()
) => {
  const fits = space >= panelMin(rem) + listMin(rem);

  update({
    fits,
    available: enabled && fits,
    roomy: enabled ? space >= panelByDefault(rem) : state.roomy,
  });
};

let workspace: string | null = null;
let page: string | null = null;

export const syncPanelIssue = (
  issue: string | null,
  slug: string,
  scope: PanelScope,
  path: string
) => {
  const moved = path !== page;

  page = path;

  if (slug !== workspace || scope !== snapshot().scope) {
    workspace = slug;
    update({ issue, scope, picked: false });
  } else if (issue !== null && issue !== snapshot().issue) {
    update({ issue, picked: false });
  } else if (issue === null && moved && snapshot().picked) {
    update({ issue: null, picked: false });
  }
};

export const writePanelUrl = () => {
  const url = new URL(window.location.href);
  const { issue, open, picked } = snapshot();
  const key = open && !picked ? issue : null;

  if (key === null) {
    url.searchParams.delete("issue");
  } else {
    url.searchParams.set("issue", key);
  }

  if (url.href !== window.location.href) {
    History.prototype.replaceState.call(
      window.history,
      window.history.state,
      "",
      url
    );
  }
};

const setOpen = (open: boolean) => {
  localStorage.setItem(openKey, String(open));
  update({ open });
  writePanelUrl();
};

export const openPanel = (key: string | null) => {
  if (!panelAvailable()) {
    return false;
  }

  localStorage.setItem(openKey, "true");
  update(
    key === null ? { open: true } : { issue: key, open: true, picked: false }
  );
  writePanelUrl();

  return true;
};

export const closePanel = () => {
  setOpen(false);
};

export const peekIssue = (key: string) => {
  if (panelShown() && panelIssue() === key) {
    closePanel();

    return true;
  }

  return openPanel(key);
};

export const showInPanel = (key: string) => panelShown() && openPanel(key);

const effectiveOpening = (current: PanelState): IssueOpening =>
  current.opening ?? (current.open || current.roomy ? "panel" : "page");

export const issueOpening = () => effectiveOpening(snapshot());

export const useIssueOpening = () =>
  useSyncExternalStore(subscribe, issueOpening, () => "panel" as const);

export const setIssueOpening = (opening: IssueOpening) => {
  localStorage.setItem(openingKey, opening);
  update({ opening });
};

export const openIssueRow = (key: string) =>
  effectiveOpening(snapshot()) === "panel" && openPanel(key);

const issueKeyOfRow = (queryClient: QueryClient, id: string | undefined) =>
  id === undefined ? null : (findIssue(queryClient, id)?.key ?? null);

export const panelVisible = (current: PanelState) =>
  current.open && current.available && current.issue !== null;

export const togglePanel = (queryClient: QueryClient) => {
  if (panelVisible(snapshot())) {
    closePanel();

    return;
  }

  openPanel(
    issueKeyOfRow(queryClient, focusedId() ?? undefined) ??
      panelIssue() ??
      issueKeyOfRow(queryClient, rowOrder()[0])
  );
};

const savedKey = (key: string | null) =>
  key !== null && /-\d+$/u.test(key) ? key : null;

export const showFirstRow = (queryClient: QueryClient) => {
  const key =
    savedKey(issueKeyOfRow(queryClient, focusedId() ?? undefined)) ??
    rowOrder()
      .map((id) => savedKey(issueKeyOfRow(queryClient, id)))
      .find((found) => found !== null) ??
    null;

  if (key === null) {
    return false;
  }

  update({ issue: key, picked: true });
  writePanelUrl();

  return true;
};

export const peekFocused = (queryClient: QueryClient) => {
  const key = issueKeyOfRow(queryClient, focusedId() ?? undefined);

  if (key !== null) {
    peekIssue(key);
  }
};

export const focusPanelRow = (queryClient: QueryClient) => {
  const key = panelIssue();
  const issue = key === null ? null : findIssueByKey(queryClient, key);

  const row =
    issue === null
      ? null
      : document.querySelector<HTMLElement>(
          `[data-issue="${CSS.escape(issue.id)}"]`
        );

  row?.focus({ preventScroll: true });

  return row !== null;
};

export const returnFocusToList = (queryClient: QueryClient) => {
  if (focusPanelRow(queryClient)) {
    return;
  }

  if (hasRows()) {
    moveFocus(1);
  } else if (document.activeElement instanceof HTMLElement) {
    // oxlint-disable-next-line github/no-blur -- Escape leaves the panel; no list row exists to take the focus.
    document.activeElement.blur();
  }
};

let follow: ReturnType<typeof setTimeout> | undefined;

export const followFocus = (queryClient: QueryClient) => {
  clearTimeout(follow);

  if (!panelShown()) {
    return;
  }

  const key = issueKeyOfRow(queryClient, focusedId() ?? undefined);

  if (key === null) {
    return;
  }

  update({ pending: key });

  follow = setTimeout(() => {
    if (panelShown() && snapshot().pending === key) {
      openPanel(key);
    }
  }, 80);
};

export const stepFromPanel = (queryClient: QueryClient, step: 1 | -1) => {
  if (focusPanelRow(queryClient)) {
    moveFocus(step);
    followFocus(queryClient);
  }
};

const intercept =
  (open: (key: string) => boolean) => (event: MouseEvent, key: string) => {
    const modified = event.metaKey || event.ctrlKey || event.shiftKey;

    if (event.defaultPrevented || event.button !== 0 || modified) {
      return false;
    }

    const handled = event.altKey ? openPanel(key) : open(key);

    if (handled) {
      event.preventDefault();
    }

    return handled;
  };

export const interceptIssueClick = intercept(showInPanel);

export const interceptRowClick = intercept(openIssueRow);

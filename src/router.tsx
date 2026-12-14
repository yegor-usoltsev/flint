import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { getGlobalStartContext } from "@tanstack/react-start";
import type { ReactNode } from "react";

import { PagePending } from "~/components/page-pending";
import { RouteError } from "~/components/route-error";
import { RouteNotFound } from "~/components/route-not-found";
import { rememberImportFailure } from "~/lib/import-recovery";
import type { IssueOrigin } from "~/lib/issue-view";
import { refetchOnFocus } from "~/lib/realtime";
import { routeTree } from "~/routeTree.gen";

const NotFound = () => <RouteNotFound />;

const mobileSidebarShown = () =>
  document.querySelector("[data-slot=sidebar][data-mobile=true]") !== null;

export const getRouter = () => {
  if (typeof window !== "undefined") {
    window.addEventListener("vite:preloadError", rememberImportFailure);
  }

  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        refetchOnWindowFocus: refetchOnFocus,
        retry: false,
        staleTime: 30_000,
      },
    },
  });

  const QueryProvider = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

  return createRouter({
    routeTree,
    context: { queryClient },
    defaultErrorComponent: RouteError,
    defaultNotFoundComponent: NotFound,
    defaultPendingComponent: PagePending,
    defaultPendingMs: 300,
    defaultPreload: "intent",
    defaultPreloadStaleTime: 0,
    defaultViewTransition: typeof CSS !== "undefined" &&
      CSS.supports("selector(:active-view-transition-type(a))") && {
        types: ({ pathChanged }) =>
          pathChanged && !mobileSidebarShown() ? ["page"] : false,
      },
    scrollRestoration: true,
    scrollToTopSelectors: ["[data-page-scroll]"],
    ssr: { nonce: getGlobalStartContext()?.nonce },
    Wrap: QueryProvider,
  });
};

declare module "@tanstack/react-router" {
  interface HistoryState {
    from?: IssueOrigin;
    full?: boolean;
    walk?: string[];
  }

  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}

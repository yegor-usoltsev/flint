import { useQueryClient } from "@tanstack/react-query";
import { WandSparklesIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { toast } from "~/components/ui/toast";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "~/components/ui/tooltip";
import { ApiError, flint, useMe } from "~/lib/api";
import type { Issue, JevTriage, ProjectDetail } from "~/lib/api-types";
import { queueIssueRequest } from "~/lib/use-update-issue";
import type { IssuePatch } from "~/lib/use-update-issue";

const label = "Autofill";

const hintClass = {
  pills:
    "hit-area relative flex h-6 items-center gap-1.5 rounded-full px-2 text-xs font-medium text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50",
  rail: "-ml-1.5 flex min-h-7 items-center gap-2 rounded-full py-0.5 pr-2.5 pl-1.5 font-medium text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50",
};

type Target =
  | { issue: Issue }
  | {
      onSuggest: (patch: IssuePatch) => void;
      text: { description: string; title: string };
    };

const nothingFound = ({ labelIds, priority }: JevTriage) => {
  if (priority === null && labelIds.length === 0) {
    toast.add({ title: "No confident suggestion" });
  }
};

const notifyFailure = (error: Error) => {
  toast.add({
    description:
      error instanceof ApiError && error.code.startsWith("jev_")
        ? "Try again later"
        : error.message,
    title: "Could not autofill",
    type: "error",
  });
};

export const JevButton = ({
  empty,
  layout,
  project,
  ...target
}: Target & {
  empty: boolean;
  layout: keyof typeof hintClass;
  project: ProjectDetail;
}) => {
  const queryClient = useQueryClient();
  const enabled = useMe().data?.jev === true;
  const [pending, setPending] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;

    return () => {
      mounted.current = false;
    };
  }, []);

  if (!enabled || !empty) {
    return null;
  }

  const ask = async () => {
    const params = { key: project.key };

    if ("issue" in target) {
      await queueIssueRequest(queryClient, target.issue, async (base) => {
        const result: JevTriage = await flint((client) =>
          client.triage.triage({
            params,
            payload: { issueKey: target.issue.key },
          })
        );

        if (result.issue?.version === base.version) {
          toast.add({ title: "No changes to suggest" });
        }

        return result.issue ?? target.issue;
      });

      return;
    }

    const result: JevTriage = await flint((client) =>
      client.triage.triage({ params, payload: target.text })
    );

    nothingFound(result);

    const patch: IssuePatch = { addLabelIds: result.labelIds };

    if (result.priority !== null) {
      patch.priority = result.priority;
    }

    if (mounted.current) {
      target.onSuggest(patch);
    }
  };

  const run = async () => {
    setPending(true);

    await ask()
      .catch(notifyFailure)
      .finally(() => {
        setPending(false);
      });
  };

  const disabled =
    pending || ("text" in target && target.text.title.trim() === "");

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            aria-label={label}
            className={hintClass[layout]}
            disabled={disabled}
            onClick={() => {
              void run();
            }}
            type="button"
          />
        }
      >
        <WandSparklesIcon
          className={pending ? "size-4 animate-pulse" : "size-4"}
        />
        {label}
      </TooltipTrigger>
      <TooltipContent>Suggest priority and labels</TooltipContent>
    </Tooltip>
  );
};

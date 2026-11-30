import { useQueryClient } from "@tanstack/react-query";
import { WandSparklesIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { toast } from "~/components/ui/toast";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "~/components/ui/tooltip";
import { request, useMe } from "~/lib/api";
import type { Issue, JevTriage, ProjectDetail } from "~/lib/api-types";
import { notifyError } from "~/lib/notify";
import { queueIssueRequest } from "~/lib/use-update-issue";
import type { IssuePatch } from "~/lib/use-update-issue";

const label = "Suggest priority and labels with Jev";

type Target =
  | { issue: Issue }
  | {
      onSuggest: (patch: IssuePatch) => void;
      text: { description: string; title: string };
    };

const nothingFound = ({ labelIds, priority }: JevTriage) => {
  if (priority === null && labelIds.length === 0) {
    toast.add({ title: "Jev has no confident suggestion" });
  }
};

export const JevButton = ({
  project,
  ...target
}: Target & { project: ProjectDetail }) => {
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

  if (!enabled) {
    return null;
  }

  const ask = async () => {
    const params = { key: project.key };

    if ("issue" in target) {
      await queueIssueRequest(queryClient, target.issue, async (base) => {
        const result = await request("POST /projects/:key/triage", {
          body: { issueKey: target.issue.key },
          params,
        });

        if (result.issue?.version === base.version) {
          toast.add({ title: "Jev suggests no changes" });
        }

        return result.issue ?? target.issue;
      });

      return;
    }

    const result = await request("POST /projects/:key/triage", {
      body: target.text,
      params,
    });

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
    await ask().catch(notifyError("Jev could not help"));
    setPending(false);
  };

  const disabled =
    pending || ("text" in target && target.text.title.trim() === "");

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            aria-label={label}
            disabled={disabled}
            onClick={() => {
              void run();
            }}
            size="icon-sm"
            variant="ghost"
          />
        }
      >
        <WandSparklesIcon className={pending ? "animate-pulse" : undefined} />
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
};

import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  CornerLeftUpIcon,
  ListTreeIcon,
  OctagonAlertIcon,
  OctagonMinusIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useId, useState } from "react";
import type { ComponentProps } from "react";

import { useSearch, useStatuses } from "~/components/command-palette";
import { SummaryButton } from "~/components/issue-development";
import { BlockedIcon } from "~/components/issue-parts";
import { PropertyButton } from "~/components/issue-properties";
import type { Layout } from "~/components/issue-properties";
import { StatusIcon } from "~/components/status-icon";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "~/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "~/components/ui/tooltip";
import type { Issue, RelatedIssue } from "~/lib/api-types";
import { interceptIssueClick } from "~/lib/issue-panel";
import { notifyError } from "~/lib/notify";
import { issueQuery } from "~/lib/queries";
import {
  childProgress,
  relatedIssues,
  relationsSummary,
} from "~/lib/relations";
import type { RelationKind } from "~/lib/relations";
import { useUpdateIssue } from "~/lib/use-update-issue";
import { useWorkspace } from "~/lib/use-workspace";

const kinds: { icon: LucideIcon; kind: RelationKind; label: string }[] = [
  { icon: CornerLeftUpIcon, kind: "parent", label: "Parent" },
  { icon: OctagonMinusIcon, kind: "blockedBy", label: "Blocked by" },
  { icon: OctagonAlertIcon, kind: "blocks", label: "Blocks" },
  { icon: ListTreeIcon, kind: "children", label: "Sub-issues" },
];

type Target = Pick<RelatedIssue, "id" | "key" | "projectId">;

const relationPatch = (kind: RelationKind, id: string, related: boolean) => {
  if (kind === "parent" || kind === "children") {
    return { parentId: related ? id : null };
  }

  return related ? { addBlockedByIds: [id] } : { removeBlockedByIds: [id] };
};

const useRelate = (issue: Issue) => {
  const queryClient = useQueryClient();
  const updateIssue = useUpdateIssue();

  return async (kind: RelationKind, other: Target, related: boolean) => {
    if (kind === "parent" || kind === "blockedBy") {
      updateIssue(issue, relationPatch(kind, other.id, related));

      return;
    }

    try {
      updateIssue(
        await queryClient.query(issueQuery(other.projectId, other.key)),
        relationPatch(kind, issue.id, related),
        {
          onSaved: () => {
            void queryClient.invalidateQueries(
              issueQuery(issue.projectId, issue.key)
            );
          },
        }
      );
    } catch (error) {
      notifyError(`Could not update ${other.key}`)(
        error instanceof Error ? error : new Error(String(error))
      );
    }
  };
};

const IssueOptions = ({
  hidden,
  onSelect,
  query,
}: {
  hidden: Set<string>;
  onSelect: (issue: Target) => void;
  query: string;
}) => {
  const { slug } = useWorkspace();
  const { current, failed, results } = useSearch(slug, query);
  const statuses = useStatuses(slug);
  const searching = results === null && query.trim().length >= 2;

  if (failed) {
    return <CommandEmpty>Search failed</CommandEmpty>;
  }

  return (
    <>
      <CommandEmpty>
        {results === null && !searching ? "Type a key or title" : null}
        {searching ? "Searching…" : null}
        {results === null ? null : "No matches"}
      </CommandEmpty>
      <CommandGroup>
        {results?.issues.flatMap((issue) => {
          const status = statuses.get(issue.statusId);

          return hidden.has(issue.id)
            ? []
            : [
                <CommandItem
                  disabled={!current}
                  key={issue.id}
                  onSelect={() => {
                    onSelect(issue);
                  }}
                  value={issue.id}
                >
                  {status === undefined ? null : (
                    <StatusIcon
                      category={status.category}
                      color={status.color}
                    />
                  )}
                  <span className="text-muted-foreground shrink-0">
                    {issue.key}
                  </span>
                  <span className="truncate">{issue.title}</span>
                </CommandItem>,
              ];
        })}
      </CommandGroup>
    </>
  );
};

export const AddRelation = ({
  issue,
  layout,
}: {
  issue: Issue;
  layout: Layout;
}) => {
  const relate = useRelate(issue);
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<RelationKind | null>(null);
  const [query, setQuery] = useState("");

  const label =
    kinds.find((item) => item.kind === kind)?.label ?? "Add relation";

  const related = kind === null ? [] : relatedIssues(issue.relations, kind);

  return (
    <Popover
      onOpenChange={(next) => {
        setOpen(next);
        setKind(null);
        setQuery("");
      }}
      open={open}
    >
      <PopoverTrigger
        render={
          <PropertyButton layout={layout}>
            <PlusIcon
              aria-hidden
              className="text-muted-foreground size-4 shrink-0"
            />
            <span className="text-muted-foreground">Add relation</span>
          </PropertyButton>
        }
      />
      <PopoverContent
        align="start"
        aria-label="Add relation"
        // oxlint-disable-next-line shadcn/no-restyle -- Command brings its own padding around the input and list.
        className="w-80 max-w-[calc(100vw-2rem)] gap-0 p-0"
      >
        <Command shouldFilter={kind === null}>
          <CommandInput
            aria-label={label}
            onValueChange={setQuery}
            placeholder={`${label}…`}
            value={query}
          />
          <CommandList>
            {kind === null ? (
              <>
                <CommandEmpty>No matches</CommandEmpty>
                <CommandGroup>
                  {kinds.map((item) => (
                    <CommandItem
                      key={item.kind}
                      onSelect={() => {
                        setKind(item.kind);
                        setQuery("");
                      }}
                      value={item.label}
                    >
                      <item.icon />
                      {item.label}…
                    </CommandItem>
                  ))}
                </CommandGroup>
              </>
            ) : (
              <IssueOptions
                hidden={new Set([issue, ...related].map(({ id }) => id))}
                onSelect={(other) => {
                  void relate(kind, other, true);
                  setOpen(false);
                }}
                query={query}
              />
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
};

const RelationLink = ({
  children,
  issueKey,
  ...props
}: ComponentProps<"a"> & { issueKey: string }) => {
  const { slug } = useWorkspace();

  return (
    <Link
      {...props}
      className="focus-visible:ring-ring flex h-full min-w-0 flex-1 items-center gap-2 rounded-sm outline-none focus-visible:ring-2"
      onClick={(event) => {
        interceptIssueClick(event, issueKey);
      }}
      params={{ issueKey, slug }}
      state={(previous) => ({ full: previous.full })}
      to="/$slug/issue/$issueKey"
    >
      {children}
    </Link>
  );
};

const RelationRow = ({
  issue,
  label,
  onRemove,
}: {
  issue: RelatedIssue;
  label: string;
  onRemove: (() => void) | undefined;
}) => (
  <li className="group/relation hover:bg-accent/60 -mx-2 flex h-11 items-center rounded-md px-2 md:h-7">
    <Tooltip>
      <TooltipTrigger render={<RelationLink issueKey={issue.key} />}>
        <StatusIcon
          category={issue.status.category}
          color={issue.status.color}
        />
        <span className="sr-only">{issue.status.name}</span>
        <span className="text-muted-foreground shrink-0">{issue.key}</span>
        <span className="truncate">{issue.title}</span>
      </TooltipTrigger>
      <TooltipContent className="max-w-80 break-words" side="left">
        {issue.title}
      </TooltipContent>
    </Tooltip>
    {onRemove === undefined ? null : (
      <button
        aria-label={`Remove ${issue.key} from ${label}`}
        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring hit-area relative flex size-6 shrink-0 items-center justify-center rounded-md outline-none focus-visible:ring-2 md:opacity-0 md:group-hover/relation:opacity-100 md:focus-visible:opacity-100"
        onClick={onRemove}
        type="button"
      >
        <XIcon aria-hidden className="size-3.5" />
      </button>
    )}
  </li>
);

const RelationGroups = ({
  editable,
  issue,
}: {
  editable: boolean;
  issue: Issue;
}) => {
  const relate = useRelate(issue);

  return (
    <>
      {kinds.map(({ kind, label }) => {
        const related = relatedIssues(issue.relations, kind);

        return related.length === 0 ? null : (
          <div className="flex w-full flex-col" key={kind}>
            <h3 className="text-muted-foreground py-1 text-xs">
              {label}
              {kind === "children"
                ? ` ${childProgress(issue.relations)}`
                : null}
            </h3>
            <ul className="flex flex-col">
              {related.map((other) => (
                <RelationRow
                  issue={other}
                  key={other.id}
                  label={label}
                  onRemove={
                    editable
                      ? () => {
                          void relate(kind, other, false);
                        }
                      : undefined
                  }
                />
              ))}
            </ul>
          </div>
        );
      })}
    </>
  );
};

export const IssueRelations = ({
  collapsible = false,
  editable,
  issue,
}: {
  collapsible?: boolean;
  editable: boolean;
  issue: Issue;
}) => {
  const heading = useId();
  const details = useId();
  const [expanded, setExpanded] = useState(false);
  const summary = relationsSummary(issue.relations);

  if (summary === "" && (collapsible || !editable)) {
    return null;
  }

  return (
    <section aria-labelledby={heading} className="flex flex-col">
      <h2
        className={
          collapsible
            ? "sr-only"
            : "text-muted-foreground flex h-7 items-center font-medium"
        }
        id={heading}
      >
        Relations
      </h2>
      {collapsible ? (
        <SummaryButton
          details={details}
          expanded={expanded}
          icon={
            issue.blocked ? (
              <BlockedIcon blocked />
            ) : (
              <ListTreeIcon className="size-3.5" />
            )
          }
          onToggle={setExpanded}
        >
          <span className="font-medium">{summary}</span>
        </SummaryButton>
      ) : null}
      {collapsible && !expanded ? null : (
        <div className="flex flex-col items-start gap-1" id={details}>
          <RelationGroups editable={editable} issue={issue} />
          {editable && !collapsible ? (
            <AddRelation issue={issue} layout="rail" />
          ) : null}
        </div>
      )}
    </section>
  );
};

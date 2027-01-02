import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { ChevronRightIcon, SquarePenIcon } from "lucide-react";
import { createContext, use, useCallback, useRef, useState } from "react";
import type { RefObject, ReactNode } from "react";

import { AttachButton } from "~/components/attach-button";
import { IssueProperties } from "~/components/issue-properties";
import { JevButton } from "~/components/jev-button";
import { LazyMarkdownEditor } from "~/components/lazy-editor";
import type { MarkdownEditorHandle } from "~/components/markdown-editor";
import { SubmitHint } from "~/components/shortcuts-dialog";
import { Swatch } from "~/components/swatch";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "~/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { FieldError } from "~/components/ui/field";
import { Switch } from "~/components/ui/switch";
import { present } from "~/contract/client";
import { ApiError, flint } from "~/lib/api";
import type { Issue, IssueSummary, ProjectDetail } from "~/lib/api-types";
import { projectFiles } from "~/lib/attachment-owner";
import { countChecklist } from "~/lib/checklist";
import { newId } from "~/lib/ids";
import { sortKeyBetween } from "~/lib/issue-view";
import {
  draftKey,
  emptyText,
  readDraft,
  restoreSubmitted,
  savedProperties,
  setCreateError,
  settleSubmitted,
  titleLimit,
  useCreateError,
  writeDraft,
} from "~/lib/new-issue-draft";
import type { DraftText, Properties, Submitted } from "~/lib/new-issue-draft";
import { notifyWithAction } from "~/lib/notify";
import {
  filteredIssuesKey,
  issuesQuery,
  projectQuery,
  projectsQuery,
} from "~/lib/queries";
import { useStoredText, useUploading } from "~/lib/use-draft";
import { useCommands } from "~/lib/use-hotkey";
import { issueListKeys, withLabelChanges } from "~/lib/use-update-issue";
import { useWorkspace } from "~/lib/use-workspace";

interface CreateTarget {
  projectKey?: string;
  statusId?: string;
}

interface NewIssue extends Properties {
  description: string;
  id: string;
  sortKey?: string;
  title: string;
}

const CreateIssueContext = createContext<
  ((target?: CreateTarget) => void) | null
>(null);

export const useCreateIssue = () => {
  const open = use(CreateIssueContext);

  if (open === null) {
    throw new Error("CreateIssueProvider is missing");
  }

  return open;
};

const toSummary = ({
  deletedAt: _deleted,
  description: _description,
  links: _links,
  ...summary
}: Issue): IssueSummary => summary;

const updateLists = (
  queryClient: QueryClient,
  project: ProjectDetail,
  update: (issues: IssueSummary[]) => IssueSummary[]
) => {
  const change = (issues: IssueSummary[] | undefined) =>
    issues === undefined ? issues : update(issues);

  queryClient.setQueryData<IssueSummary[]>(
    issuesQuery(project).queryKey,
    change
  );
  queryClient.setQueriesData<IssueSummary[]>(
    { queryKey: filteredIssuesKey(project) },
    change
  );
};

const replaceIssue = (
  queryClient: QueryClient,
  project: ProjectDetail,
  id: string,
  issue: IssueSummary | null
) => {
  updateLists(queryClient, project, (issues) =>
    issues.flatMap((item) => {
      if (item.id !== id) {
        return [item];
      }

      return issue === null ? [] : [issue];
    })
  );
};

const pendingIssue = (
  project: ProjectDetail,
  draft: NewIssue
): IssueSummary => {
  const { done, total } = countChecklist(draft.description);
  const now = new Date().toISOString();

  return {
    ...draft,
    sortKey: draft.sortKey ?? sortKeyBetween(undefined, undefined),
    blocked: false,
    canceledAt: null,
    checklistDone: done,
    checklistTotal: total,
    ciState: null,
    completedAt: null,
    createdAt: now,
    creatorId: "",
    key: `${project.key}-?`,
    number: 0,
    projectId: project.id,
    pullRequestState: null,
    updatedAt: now,
    version: 0,
  };
};

const useSubmitIssue = () => {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const workspace = useWorkspace();
  const openCreate = use(CreateIssueContext);

  const submit = async (
    project: ProjectDetail,
    draft: NewIssue,
    submitted: Submitted
  ) => {
    const lists = issueListKeys(project.id);

    await Promise.all(
      lists.map(async (queryKey) => {
        await queryClient.cancelQueries({ queryKey });
      })
    );
    updateLists(queryClient, project, (issues) => [
      ...issues,
      pendingIssue(project, draft),
    ]);

    try {
      const issue = await flint((client) =>
        client.issues.create({
          params: { key: project.key },
          payload: present(draft),
        })
      );

      replaceIssue(queryClient, project, draft.id, toSummary(issue));
      settleSubmitted(submitted);
      notifyWithAction({
        action: "Open",
        description: issue.title,
        onAction: () => {
          void navigate({
            params: { issueKey: issue.key, slug: workspace.slug },
            to: "/$slug/issue/$issueKey",
          });
        },
        title: `Created ${issue.key}`,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const invalid = error instanceof ApiError && error.status === 400;

      replaceIssue(queryClient, project, draft.id, null);
      restoreSubmitted(submitted, invalid ? message : null);
      notifyWithAction({
        action: invalid ? "Edit" : "Retry",
        description: message,
        onAction: () => {
          if (invalid) {
            openCreate?.({ projectKey: project.key });
          } else {
            void submit(project, draft, submitted);
          }
        },
        title: `Could not create “${draft.title}”`,
        type: "error",
      });
    }

    await Promise.all(
      lists.map(async (queryKey) => {
        await queryClient.invalidateQueries({ queryKey });
      })
    );
  };

  return submit;
};

const defaultStatus = (statuses: ProjectDetail["statuses"]) =>
  statuses.find((status) => status.category === "backlog") ??
  statuses.find((status) => status.category === "unstarted") ??
  statuses[0];

const defaultProperties = (
  project: ProjectDetail,
  statusId?: string
): Properties => ({
  assigneeId: null,
  labelIds: [],
  priority: 0,
  statusId: statusId ?? defaultStatus(project.statuses)?.id ?? "",
});

const ProjectPicker = ({
  disabled,
  onChange,
  project,
}: {
  disabled: boolean;
  onChange: (key: string) => void;
  project: ProjectDetail;
}) => {
  const workspace = useWorkspace();
  const projects = useQuery(projectsQuery(workspace.slug)).data ?? [];

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            aria-label={`Project: ${project.name}`}
            disabled={disabled}
            size="xs"
            variant="outline"
          />
        }
      >
        <Swatch color={project.color} />
        {project.key}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuRadioGroup onValueChange={onChange} value={project.key}>
          {projects.map((item) => (
            <DropdownMenuRadioItem key={item.id} value={item.key}>
              <Swatch color={item.color} />
              <span className="truncate">{item.name}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

const titleProblem = (title: string) => {
  const { length } = title.trim();

  if (length === 0) {
    return "A title is required";
  }

  return length > titleLimit
    ? `The title is ${length} characters; the limit is ${titleLimit}`
    : null;
};

const CreateForm = ({
  initialStatusId,
  onClose,
  onProjectChange,
  onTextChange,
  project,
  text: { description, title },
}: {
  initialStatusId?: string;
  onClose: () => void;
  onProjectChange: (key: string) => void;
  onTextChange: (change: (text: DraftText) => DraftText) => void;
  project: ProjectDetail;
  text: DraftText;
}) => {
  const queryClient = useQueryClient();
  const submit = useSubmitIssue();

  const [titleError, setTitleError] = useState<string | null>(null);
  const failure = useCreateError(project.key);

  const setTitle = (next: string) => {
    onTextChange((text) => ({ ...text, title: next }));

    if (titleError !== null) {
      setTitleError(titleProblem(next));
    }
  };

  const setDescription = (next: string) => {
    onTextChange((text) => ({ ...text, description: next }));
  };

  const [more, setMore] = useState(false);
  const descriptionKey = draftKey(project.key, "description");
  const uploading = useUploading(descriptionKey);

  const descriptionDraft = {
    key: descriptionKey,
    read: () => readDraft(project.key).description,
  };

  const [round, setRound] = useState(0);
  const titleInput = useRef<HTMLTextAreaElement>(null);
  const editor = useRef<MarkdownEditorHandle>(null);

  const [properties, setProperties] = useState(() => {
    const saved = savedProperties.get(project.key);

    return saved === undefined
      ? defaultProperties(project, initialStatusId)
      : { ...saved, statusId: initialStatusId ?? saved.statusId };
  });

  const changeProperties = (next: Properties) => {
    savedProperties.set(project.key, next);
    setProperties(next);
  };

  const create = () => {
    if (uploading) {
      return;
    }

    const problem = titleProblem(title);

    if (problem !== null) {
      setTitleError(problem);
      titleInput.current?.focus();

      return;
    }

    setCreateError(project.key, null);
    savedProperties.set(project.key, properties);

    const first = queryClient
      .getQueryData<IssueSummary[]>(issuesQuery(project).queryKey)
      ?.filter((issue) => issue.statusId === properties.statusId)
      .toSorted((a, b) => (a.sortKey < b.sortKey ? -1 : 1))[0];

    void submit(
      project,
      {
        ...properties,
        description,
        id: newId(),
        sortKey:
          first === undefined
            ? undefined
            : sortKeyBetween(undefined, first.sortKey),
        title: title.trim(),
      },
      { properties, projectKey: project.key, text: { description, title } }
    );

    if (more) {
      onTextChange(() => emptyText);
      setRound(round + 1);
      titleInput.current?.focus();
    } else {
      onClose();
    }
  };

  const draft: IssueSummary = {
    ...properties,
    blocked: false,
    canceledAt: null,
    checklistDone: 0,
    checklistTotal: 0,
    ciState: null,
    completedAt: null,
    createdAt: "",
    creatorId: "",
    id: "new",
    key: "",
    number: 0,
    projectId: project.id,
    pullRequestState: null,
    sortKey: "",
    title,
    updatedAt: "",
    version: 0,
  };

  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        create();
      }}
    >
      <div className="flex items-center gap-1.5 px-4 pt-4">
        <ProjectPicker
          disabled={uploading}
          onChange={onProjectChange}
          project={project}
        />
        <ChevronRightIcon className="text-muted-foreground size-3.5" />
        <DialogTitle>New issue</DialogTitle>
        <DialogDescription className="sr-only">
          Write a title, an optional description and set properties.
        </DialogDescription>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-4 pt-3 pb-2">
        <textarea
          aria-describedby={
            titleError === null ? undefined : "new-issue-title-error"
          }
          aria-invalid={titleError !== null}
          aria-label="Issue title"
          autoFocus
          className="placeholder:text-muted-foreground field-sizing-content w-full resize-none bg-transparent text-lg leading-7 font-semibold outline-none"
          onChange={(event) => {
            setTitle(event.target.value.replaceAll("\n", " "));
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) {
              return;
            }

            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              create();
            } else if (event.key === "Enter") {
              event.preventDefault();
              editor.current?.focus();
            }
          }}
          maxLength={titleLimit}
          placeholder="Issue title"
          ref={titleInput}
          rows={1}
          value={title}
        />
        {titleError === null ? null : (
          <FieldError id="new-issue-title-error">{titleError}</FieldError>
        )}
        <LazyMarkdownEditor
          attachments={null}
          className="text-prose min-h-20"
          key={round}
          label="Description"
          onChange={setDescription}
          onSubmit={create}
          focusHint="Type / for blocks"
          placeholder="Add a description…"
          draft={descriptionDraft}
          ref={editor}
          uploadTo={projectFiles(project.key)}
          value={description}
        />
      </div>
      {failure === null ? null : (
        <div className="px-4 pb-2">
          <FieldError>Could not create the issue: {failure}</FieldError>
        </div>
      )}
      <div className="flex flex-wrap gap-1.5 px-4 pb-3 max-sm:gap-x-2 max-sm:gap-y-5">
        <IssueProperties
          issue={draft}
          layout="pills"
          onChange={(patch) => {
            changeProperties(withLabelChanges(properties, patch));
          }}
          project={project}
        >
          <JevButton
            empty={draft.priority === 0 || draft.labelIds.length === 0}
            layout="pills"
            key={round}
            onSuggest={(patch) => {
              setProperties((current) => {
                const next = withLabelChanges(current, patch);

                const capped = {
                  ...next,
                  labelIds: next.labelIds.slice(0, 100),
                };

                // oxlint-disable-next-line react-doctor/no-side-effect-in-state-updater-function -- Saving the same draft again is harmless, and the updater must read the newest state after the async suggestion.
                savedProperties.set(project.key, capped);

                return capped;
              });
            }}
            project={project}
            text={{ description, title }}
          />
        </IssueProperties>
      </div>
      <div className="bg-surface-1 flex items-center gap-3 border-t px-4 py-2.5 sm:rounded-b-xl">
        {/* oxlint-disable-next-line jsx-a11y/label-has-associated-control -- The Switch renders the control inside the label. */}
        <label className="text-muted-foreground hit-area relative flex items-center gap-2 text-xs whitespace-nowrap">
          <Switch checked={more} onCheckedChange={setMore} size="sm" />
          Create more
        </label>
        <div className="ml-auto">
          <AttachButton
            onFiles={(files) => {
              editor.current?.upload(files);
            }}
          />
        </div>
        <Button disabled={uploading} size="sm" type="submit">
          {uploading ? "Uploading…" : "Create issue"}
          <SubmitHint />
        </Button>
      </div>
    </form>
  );
};

const CreateDialog = ({
  onOpenChange,
  open,
  opener,
  target,
}: {
  onOpenChange: (open: boolean) => void;
  open: boolean;
  opener: RefObject<HTMLElement | null>;
  target: CreateTarget;
}) => {
  const workspace = useWorkspace();
  const projects = useQuery(projectsQuery(workspace.slug)).data ?? [];
  const [chosen, setChosen] = useState<string | undefined>(undefined);
  const key = chosen ?? target.projectKey ?? projects[0]?.key ?? "";
  const [title] = useStoredText(draftKey(key, "title"));
  const [description] = useStoredText(draftKey(key, "description"));
  const text = { description: description ?? "", title: title ?? "" };

  const setText = (change: (current: DraftText) => DraftText) => {
    writeDraft(key, change(readDraft(key)));
  };

  const changeProject = (next: string) => {
    const current = readDraft(key);

    writeDraft(key, emptyText);
    writeDraft(next, current);
    setChosen(next);
  };

  const project = useQuery({
    ...projectQuery(key),
    enabled: open && key !== "",
  });

  return (
    <Dialog
      onOpenChange={(next) => {
        onOpenChange(next);
        setChosen(undefined);
      }}
      open={open}
    >
      <DialogContent
        // oxlint-disable-next-line shadcn/no-restyle -- The form lays out its own padded sections and footer.
        className="top-[12vh] flex max-h-[80vh] translate-y-0 flex-col gap-0 overflow-visible p-0 max-sm:top-[var(--visual-viewport-top,0px)] max-sm:h-[var(--visual-viewport-height,100dvh)] max-sm:max-h-none max-sm:max-w-none max-sm:rounded-none max-sm:ring-0 sm:max-w-2xl md:[&>[data-slot=dialog-close]]:hidden"
        finalFocus={() =>
          opener.current?.isConnected === true ? opener.current : true
        }
      >
        {project.data === undefined ? (
          <div className="p-4">
            <DialogTitle>New issue</DialogTitle>
            <DialogDescription>
              {projects.length === 0
                ? "Create a project first."
                : "Loading the project…"}
            </DialogDescription>
          </div>
        ) : (
          <CreateForm
            initialStatusId={chosen === undefined ? target.statusId : undefined}
            key={project.data.id}
            onClose={() => {
              onOpenChange(false);
            }}
            onProjectChange={changeProject}
            onTextChange={setText}
            project={project.data}
            text={text}
          />
        )}
      </DialogContent>
    </Dialog>
  );
};

export const CreateIssueProvider = ({ children }: { children: ReactNode }) => {
  const params = useParams({ strict: false });
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<CreateTarget>({});
  const opener = useRef<HTMLElement | null>(null);

  const routeProject =
    params.key ?? params.issueKey?.split("-")[0]?.toUpperCase();

  const openCreate = useCallback(
    (next: CreateTarget = {}) => {
      const active = document.activeElement;

      opener.current =
        active instanceof HTMLElement && active !== document.body
          ? active
          : null;
      setTarget({ projectKey: routeProject, ...next });
      setOpen(true);
    },
    [routeProject]
  );

  useCommands([
    {
      group: "Create",
      hotkey: { keys: "c" },
      icon: <SquarePenIcon />,
      id: "create-issue",
      label: "Create issue",
      run: () => {
        openCreate();
      },
    },
  ]);

  return (
    <CreateIssueContext value={openCreate}>
      {children}
      <CreateDialog
        onOpenChange={setOpen}
        open={open}
        opener={opener}
        target={target}
      />
    </CreateIssueContext>
  );
};

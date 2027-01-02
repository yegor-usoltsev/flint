import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { Schema } from "effect";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  EllipsisIcon,
  PencilIcon,
  TagIcon,
  Trash2Icon,
  WandSparklesIcon,
} from "lucide-react";
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";

import { AttachButton } from "~/components/attach-button";
import { ConflictDialog } from "~/components/conflict-dialog";
import type { MarkdownEditorHandle } from "~/components/markdown-editor";
import {
  MarkdownField,
  MarkdownView,
  SourceToggle,
} from "~/components/markdown-view";
import { Keys } from "~/components/shortcuts-dialog";
import { StatusIcon } from "~/components/status-icon";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { Skeleton } from "~/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "~/components/ui/tooltip";
import { UserAvatar } from "~/components/user-avatar";
import { activityFeed } from "~/lib/activity";
import type { ActivityItem } from "~/lib/activity";
import { ApiError, flint, useMe } from "~/lib/api";
import type {
  Comment,
  Issue,
  IssueEvent,
  IssueEventValue,
  ProjectDetail,
  UserRef,
} from "~/lib/api-types";
import { issueFiles } from "~/lib/attachment-owner";
import { followsEnd, seenIds } from "~/lib/held-comments";
import { newId } from "~/lib/ids";
import { formatRelative } from "~/lib/issue-view";
import { notifyError } from "~/lib/notify";
import { priorities } from "~/lib/priorities";
import type { Priority } from "~/lib/priorities";
import { labelsQuery, membersQuery, timelineQuery } from "~/lib/queries";
import { flashRemote, useRemoteFlash } from "~/lib/remote-flash";
import { readStoredText, useStoredText, useUploading } from "~/lib/use-draft";
import { useCommands } from "~/lib/use-hotkey";
import { useWorkspace } from "~/lib/use-workspace";

interface Timeline {
  comments: Comment[];
  events: IssueEvent[];
}

type EventItem = Extract<ActivityItem, { type: "event" }>;

const draftKey = (issueId: string) => `new-comment:${issueId}`;

const recentItems = 50;

const itemTime = (item: ActivityItem | undefined) => {
  if (item === undefined) {
    return -Infinity;
  }

  return Date.parse(
    item.type === "comment" ? item.comment.createdAt : item.createdAt
  );
};

const composerClass =
  "bg-card shadow-raised flex flex-col gap-2 rounded-md border p-4 pb-3";

const Time = ({ at }: { at: string }) => (
  <time
    className="text-muted-foreground shrink-0"
    dateTime={at}
    title={new Date(at).toLocaleString()}
  >
    {formatRelative(at)}
  </time>
);

const Author = ({
  strong = false,
  user,
  viaApi,
}: {
  strong?: boolean;
  user: UserRef | null;
  viaApi: boolean;
}) => (
  <>
    <span className={strong ? "font-semibold" : "font-medium"}>
      {user?.displayName ?? "Someone"}
    </span>
    {viaApi ? " via API" : null}
  </>
);

const separator = (index: number, count: number) => {
  if (index === 0) {
    return null;
  }

  return index === count - 1 ? " and " : ", ";
};

const joinClauses = (clauses: ReactNode[]) =>
  clauses.flatMap((clause, index) => [
    separator(index, clauses.length),
    <Fragment key={index}>{clause}</Fragment>,
  ]);

const priorityOf = new Map<IssueEventValue, Priority>([
  [1, 1],
  [2, 2],
  [3, 3],
  [4, 4],
]);

const useNames = (project: ProjectDetail) => {
  const workspace = useWorkspace();
  const members = useQuery(membersQuery(workspace.slug)).data ?? [];
  const labels = useQuery(labelsQuery(workspace.slug)).data ?? [];

  const member = (id: IssueEventValue) =>
    members.find((item) => item.userId === id)?.displayName ?? "someone";

  const status = (id: IssueEventValue) =>
    project.statuses.find((item) => item.id === id)?.name ?? "a removed status";

  const label = (id: string) => {
    const found = labels.find((item) => item.id === id);

    return found === undefined ? (
      "a deleted label"
    ) : (
      <span
        className="inline-flex max-w-full items-baseline gap-1 wrap-anywhere"
        data-color={found.color}
      >
        <span
          aria-hidden
          className="bg-swatch size-1.5 shrink-0 self-center rounded-full"
        />
        {found.name}
      </span>
    );
  };

  return { label, member, status };
};

const listClause = (
  verb: string,
  what: "blocker" | "label",
  ids: string[],
  name: (id: string) => ReactNode
) =>
  ids.length === 0
    ? []
    : [
        <>
          {verb} {ids.length === 1 ? what : `${what}s`}{" "}
          {joinClauses(ids.map(name))}
        </>,
      ];

const plainChanges = {
  created: "created the issue",
  deleted: "deleted the issue",
  description: "updated the description",
  restored: "restored the issue",
} as const;

const assigneeClause = (
  change: { from: IssueEventValue; to: IssueEventValue },
  actor: UserRef | null,
  names: ReturnType<typeof useNames>
) => {
  if (change.to === null) {
    return `unassigned ${names.member(change.from)}`;
  }

  return change.to === actor?.id
    ? "self-assigned the issue"
    : `assigned the issue to ${names.member(change.to)}`;
};

const clauses = (
  item: EventItem,
  names: ReturnType<typeof useNames>
): ReactNode[] =>
  item.changes.flatMap((change): ReactNode[] => {
    if (change.kind === "labels") {
      return [
        ...listClause("added", "label", change.added, names.label),
        ...listClause("removed", "label", change.removed, names.label),
      ];
    }

    if (change.kind === "blockers") {
      return [
        ...listClause("added", "blocker", change.added, String),
        ...listClause("removed", "blocker", change.removed, String),
      ];
    }

    if (change.kind === "parent") {
      return [
        change.to === null
          ? `removed parent ${change.from}`
          : `set parent to ${change.to}`,
      ];
    }

    if (change.kind === "assignee") {
      return [assigneeClause(change, item.actor, names)];
    }

    if (change.kind === "priority") {
      const priority = priorityOf.get(change.to) ?? 0;

      return [
        priority === 0
          ? "removed priority"
          : `set priority to ${priorities[priority]}`,
      ];
    }

    if (change.kind === "status") {
      return [
        `moved from ${names.status(change.from)} to ${names.status(change.to)}`,
      ];
    }

    if (change.kind === "title") {
      return [`changed title to ${String(change.to)}`];
    }

    return [plainChanges[change.kind]];
  });

const EventIcon = ({
  item,
  project,
}: {
  item: EventItem;
  project: ProjectDetail;
}) => {
  const [change] = item.changes;

  if (item.viaJev) {
    return (
      <WandSparklesIcon
        aria-hidden
        className="text-muted-foreground size-3.5"
      />
    );
  }

  if (change?.kind === "status") {
    const status = project.statuses.find((entry) => entry.id === change.to);

    if (status !== undefined) {
      return <StatusIcon category={status.category} color={status.color} />;
    }
  }

  if (item.changes.every((entry) => entry.kind === "labels")) {
    return <TagIcon aria-hidden className="text-muted-foreground size-3.5" />;
  }

  return (
    <UserAvatar
      avatarUrl={item.actor?.avatarUrl ?? ""}
      className="size-3.5"
      name={item.actor?.displayName ?? "?"}
    />
  );
};

const EventRow = ({
  item,
  project,
}: {
  item: EventItem;
  project: ProjectDetail;
}) => {
  const names = useNames(project);

  return (
    <li className="relative flex items-start gap-2.75 py-1.5 pl-0.75 text-xs">
      <span className="bg-background relative flex h-4 w-3.5 shrink-0 items-center justify-center">
        <EventIcon item={item} project={project} />
      </span>
      <span className="text-muted-foreground min-w-0 leading-4">
        {item.viaJev ? (
          <span className="font-medium">Autofill</span>
        ) : (
          <Author user={item.actor} viaApi={item.viaApi} />
        )}{" "}
        {joinClauses(clauses(item, names))}
        <span aria-hidden> · </span>
        <Time at={item.createdAt} />
      </span>
    </li>
  );
};

const useTimelineCache = (issue: Issue) => {
  const queryClient = useQueryClient();
  const { queryKey } = timelineQuery(issue);

  const update = (change: (comments: Comment[]) => Comment[]) => {
    queryClient.setQueryData<Timeline>(queryKey, (current) =>
      current === undefined
        ? current
        : { ...current, comments: change(current.comments) }
    );
  };

  const settle = (change: (comments: Comment[]) => Comment[]) => {
    update(change);

    if (queryClient.getQueryState(queryKey)?.fetchStatus === "fetching") {
      void queryClient.invalidateQueries({ queryKey });
    }
  };

  return { queryClient, queryKey, settle, update };
};

const CommentVersionSchema = Schema.Struct({
  body: Schema.String,
  version: Schema.Number,
});

const CommentItem = ({
  arrived,
  comment,
  issue,
  own,
}: {
  arrived: boolean;
  comment: Comment;
  issue: Issue;
  own: boolean;
}) => {
  const cache = useTimelineCache(issue);
  const remote = useRemoteFlash(comment.id).row;

  const [editing, setEditing, readEditing] = useStoredText(
    `comment:${comment.id}`
  );

  const [base, setBase] = useStoredText(`comment-base:${comment.id}`);
  const [deleting, setDeleting] = useState(false);
  const [conflict, setConflict] = useState<Comment | null>(null);
  const uploading = useUploading(`comment:${comment.id}`);

  const startEditing = (body: string, version: number) => {
    setEditing(body);
    setBase(String(version));
  };

  const stopEditing = () => {
    setEditing(null);
    setBase(null);
  };

  const save = useMutation({
    mutationFn: async ({ body, version }: { body: string; version: number }) =>
      await flint((client) =>
        client.comments.update({
          params: { commentId: comment.id },
          payload: { body, version },
        })
      ),
    onMutate: ({ body, version }) => {
      cache.update((comments) =>
        comments.map((item) =>
          item.id === comment.id ? { ...item, body } : item
        )
      );
      stopEditing();

      return { body: comment.body, draft: body, version };
    },
    onError: (error, _change, context) => {
      cache.update((comments) =>
        comments.map((item) =>
          item.id === comment.id ? { ...item, body: context?.body ?? "" } : item
        )
      );

      if (readEditing() === null && context !== undefined) {
        startEditing(context.draft, context.version);
      }

      const current = error instanceof ApiError ? error.current : undefined;

      if (
        error instanceof ApiError &&
        error.code === "conflict" &&
        Schema.is(CommentVersionSchema)(current)
      ) {
        cache.update((comments) =>
          comments.map((item) =>
            item.id === comment.id
              ? { ...item, body: current.body, version: current.version }
              : item
          )
        );
        setConflict({ ...comment, ...current });

        return;
      }

      notifyError("Could not save the comment")(error);
    },
    onSettled: async (_saved, error) => {
      if (error !== null) {
        await cache.queryClient.invalidateQueries({ queryKey: cache.queryKey });
      }
    },
    onSuccess: (saved) => {
      cache.settle((comments) =>
        comments.map((item) =>
          item.id === saved.id && item.version <= saved.version ? saved : item
        )
      );
    },
  });

  const remove = useMutation({
    mutationFn: async () => {
      await flint((client) =>
        client.comments.delete({ params: { commentId: comment.id } })
      );
    },
    onError: async (error) => {
      notifyError("Could not delete the comment")(error);
      await cache.queryClient.invalidateQueries({ queryKey: cache.queryKey });
    },
    onSuccess: () => {
      cache.settle((comments) =>
        comments.filter((item) => item.id !== comment.id)
      );
    },
  });

  const submit = () => {
    if (editing !== null && editing.trim() !== "" && !uploading) {
      save.mutate({
        body: editing,
        version: base === null ? comment.version : Number(base),
      });
    }
  };

  return (
    <li
      className={cn(
        "group/comment -mx-2 flex flex-col gap-1 rounded-md px-2 py-1",
        arrived && "*:animate-in *:fade-in *:duration-180",
        remote
      )}
      data-comment={comment.id}
    >
      <header className="flex min-h-6 items-center gap-2">
        <UserAvatar
          avatarUrl={comment.author.avatarUrl}
          className="size-5"
          name={comment.author.displayName}
        />
        <span className="min-w-0 truncate">
          <Author strong user={comment.author} viaApi={comment.viaApi} />
        </span>
        <Time at={comment.createdAt} />
        {comment.editedAt === null ? null : (
          <span className="text-muted-foreground">(edited)</span>
        )}
        {own && editing === null ? (
          <div className="ml-auto flex pointer-fine:opacity-0 pointer-fine:group-hover/comment:opacity-100 pointer-fine:focus-within:opacity-100 pointer-fine:has-data-popup-open:opacity-100">
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    aria-label="Comment options"
                    size="icon-xs"
                    variant="ghost"
                  />
                }
              >
                <EllipsisIcon />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  disabled={save.isPending}
                  onClick={() => {
                    startEditing(comment.body, comment.version);
                  }}
                >
                  <PencilIcon />
                  Edit
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => {
                    setDeleting(true);
                  }}
                  variant="destructive"
                >
                  <Trash2Icon />
                  Delete
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ) : null}
      </header>
      {editing === null ? (
        <MarkdownView
          attachments={issueFiles(issue.key)}
          checkable={own && !save.isPending}
          className="text-prose pl-7"
          onChange={(body) => {
            save.mutate({ body, version: comment.version });
          }}
          value={comment.body}
        />
      ) : (
        <>
          <MarkdownField
            autoFocus
            className="text-prose pl-7"
            label="Edit comment"
            onCancel={stopEditing}
            onChange={setEditing}
            draft={{
              key: `comment:${comment.id}`,
              read: () => readEditing() ?? comment.body,
            }}
            onSubmit={submit}
            uploadTo={issueFiles(issue.key)}
            value={editing}
          />
          <div className="flex justify-end gap-1.5">
            <Button onClick={stopEditing} size="sm" variant="ghost">
              Cancel
            </Button>
            <Button
              disabled={editing.trim() === "" || uploading}
              onClick={submit}
              size="sm"
            >
              {uploading ? "Uploading…" : "Save"}
            </Button>
          </div>
        </>
      )}
      <ConflictDialog
        field="comment"
        mine={editing ?? ""}
        onKeepMine={() => {
          if (conflict !== null && editing !== null) {
            setConflict(null);
            save.mutate({ body: editing, version: conflict.version });
          }
        }}
        onUseTheirs={() => {
          setConflict(null);
          stopEditing();
        }}
        saved={conflict?.body ?? null}
      />
      <AlertDialog onOpenChange={setDeleting} open={deleting}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this comment?</AlertDialogTitle>
            <AlertDialogDescription>
              The comment disappears from the issue for everyone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                remove.mutate();
              }}
              variant="destructive"
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  );
};

const CommentBox = ({ issue }: { issue: Issue }) => {
  const me = useMe().data;
  const cache = useTimelineCache(issue);
  const [stored, setBody, readBody] = useStoredText(draftKey(issue.id));
  const body = stored ?? "";
  const [source, setSource] = useState(false);
  const uploading = useUploading(draftKey(issue.id));
  const editor = useRef<MarkdownEditorHandle>(null);

  useCommands([
    {
      group: "Issue",
      hotkey: { keys: "m" },
      id: "comment",
      label: "Comment…",
      run: () => {
        editor.current?.focus();
      },
    },
  ]);

  const create = useMutation({
    mutationFn: async (comment: Comment) =>
      await flint((client) =>
        client.comments.create({
          params: { issueKey: issue.key },
          payload: { body: comment.body, id: comment.id },
        })
      ),
    onMutate: (comment) => {
      cache.update((comments) => [...comments, comment]);
      setBody(null);
    },
    onError: (error, comment) => {
      cache.update((comments) =>
        comments.filter((item) => item.id !== comment.id)
      );

      if ((readBody() ?? "") === "") {
        setBody(comment.body);
      }

      notifyError("Could not post the comment")(error);
    },
    onSettled: async (_saved, error) => {
      if (error !== null) {
        await cache.queryClient.invalidateQueries({ queryKey: cache.queryKey });
      }
    },
    onSuccess: (saved) => {
      cache.settle((comments) =>
        comments.some((item) => item.id === saved.id)
          ? comments.map((item) =>
              item.id === saved.id && item.version <= saved.version
                ? saved
                : item
            )
          : [...comments, saved]
      );
    },
  });

  const submit = () => {
    if (body.trim() === "" || uploading || me === undefined || me === null) {
      return;
    }

    create.mutate({
      body,
      author: {
        avatarUrl: me.avatarUrl,
        displayName: me.displayName,
        id: me.id,
        username: me.username,
      },
      createdAt: new Date().toISOString(),
      editedAt: null,
      version: 1,
      id: newId(),
      issueId: issue.id,
      viaApi: false,
    });
  };

  return (
    <div className={composerClass}>
      <MarkdownField
        className="text-prose min-h-12"
        label="Comment"
        onChange={setBody}
        draft={{
          key: draftKey(issue.id),
          read: () => readBody() ?? "",
        }}
        onSubmit={submit}
        placeholder="Leave a comment…"
        ref={editor}
        source={source}
        uploadTo={issueFiles(issue.key)}
        value={body}
      />
      <div className="flex items-center justify-end gap-1">
        <SourceToggle onChange={setSource} source={source} />
        <AttachButton
          onFiles={(files) => {
            editor.current?.upload(files);
          }}
        />
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                aria-keyshortcuts="Meta+Enter"
                aria-label={uploading ? "Uploading…" : "Comment"}
                disabled={body.trim() === "" || uploading}
                onClick={submit}
                size="icon-round"
                variant={body.trim() === "" ? "secondary" : "default"}
              />
            }
          >
            <ArrowUpIcon />
          </TooltipTrigger>
          <TooltipContent>
            Comment
            <Keys hotkey={{ keys: "enter", mod: true }} />
          </TooltipContent>
        </Tooltip>
      </div>
    </div>
  );
};

const runs = (items: ActivityItem[]) => {
  const result: (Comment | EventItem[])[] = [];

  for (const item of items) {
    const last = result.at(-1);

    if (item.type === "comment") {
      result.push(item.comment);
    } else if (Array.isArray(last)) {
      last.push(item);
    } else {
      result.push([item]);
    }
  }

  return result;
};

const clips = (element: Element) =>
  getComputedStyle(element).overflowY !== "visible";

const endInView = (element: HTMLElement | null) => {
  if (element === null) {
    return true;
  }

  const end = element.getBoundingClientRect().bottom;
  let top = 0;
  let bottom = window.innerHeight;

  for (
    let parent = element.parentElement;
    parent !== null;
    parent = parent.parentElement
  ) {
    if (clips(parent)) {
      const bounds = parent.getBoundingClientRect();

      top = Math.max(top, bounds.top);
      bottom = Math.min(bottom, bounds.bottom);
    }
  }

  return end >= top && end <= bottom + 1;
};

interface Seen {
  data: Timeline;
  ids: ReadonlySet<string>;
  initial: ReadonlySet<string>;
  issueId: string;
  pin: boolean;
}

const allIds = (comments: Comment[]) =>
  new Set(comments.map((comment) => comment.id));

const byData = (name: string, id: string) =>
  document.querySelector<HTMLElement>(`[data-${name}="${CSS.escape(id)}"]`);

const scrollerOf = (element: HTMLElement | null) => {
  for (
    let parent = element?.parentElement ?? null;
    parent !== null;
    parent = parent.parentElement
  ) {
    if (/auto|scroll/u.test(getComputedStyle(parent).overflowY)) {
      return parent;
    }
  }

  return document.scrollingElement;
};

const useHeldComments = (
  issueId: string,
  data: Timeline | undefined,
  me: string | undefined
) => {
  const timelineId = useId();
  const [seen, setSeen] = useState<Seen | null>(null);
  const current = seen?.issueId === issueId ? seen : null;
  const known = current?.ids ?? null;
  const comments = data?.comments;
  const endOf = () => byData("timeline-end", timelineId);

  const reader = () => ({
    draft: readStoredText(draftKey(issueId)) ?? "",
    endInView: endInView(endOf()),
    focused:
      byData("composer", timelineId)?.contains(document.activeElement) === true,
  });

  const pinned = () => {
    const scroller = scrollerOf(endOf());

    return (
      scroller !== null &&
      followsEnd(
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
        reader()
      )
    );
  };

  if (data !== undefined && (current === null || current.data !== data)) {
    setSeen({
      data,
      issueId,
      ids: seenIds({ comments: data.comments, known, me, reader }),
      initial: current?.initial ?? allIds(data.comments),
      pin: current !== null && pinned(),
    });
  }

  const isHeld = (comment: Comment) =>
    known !== null && !known.has(comment.id) && comment.author.id !== me;

  const arrived = (comment: Comment) =>
    current !== null &&
    !current.initial.has(comment.id) &&
    comment.author.id !== me;

  const held = comments?.filter(isHeld) ?? [];

  const show = () => {
    if (comments !== undefined && current !== null) {
      setSeen({ ...current, ids: allIds(comments), pin: false });
    }

    flashRemote(held.map((comment) => comment.id));
  };

  const recheck = () => {
    if (
      held.length > 0 &&
      comments !== undefined &&
      seenIds({ comments, known, me, reader }) !== known
    ) {
      show();
    }
  };

  useEffect(() => {
    const end = endOf();
    const composer = byData("composer", timelineId);
    const scroller = scrollerOf(end);
    let frame = requestAnimationFrame(recheck);

    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(recheck);
    };

    const observer = new IntersectionObserver(later, {
      root: scroller === document.scrollingElement ? null : scroller,
    });

    if (end !== null) {
      observer.observe(end);
    }

    composer?.addEventListener("focusout", later);

    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      composer?.removeEventListener("focusout", later);
    };
  });

  useLayoutEffect(() => {
    if (current?.pin !== true) {
      return;
    }

    const scroller = scrollerOf(byData("timeline-end", timelineId));

    if (scroller !== null) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  }, [current, timelineId]);

  const reveal = () => {
    const [first] = held;

    show();

    requestAnimationFrame(() => {
      byData("comment", first?.id ?? "")?.scrollIntoView({
        behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "auto"
          : "smooth",
        block: "nearest",
      });

      if (document.activeElement === document.body) {
        byData("composer", timelineId)
          ?.querySelector<HTMLElement>('[contenteditable="true"], textarea')
          ?.focus({ preventScroll: true });
      }
    });
  };

  return { arrived, held, isHeld, reveal, timelineId };
};

const NewComments = ({
  count,
  onReveal,
}: {
  count: number;
  onReveal: () => void;
}) => (
  <div
    aria-live="polite"
    className="pointer-events-none sticky bottom-4 z-10 flex h-9 items-center justify-center empty:absolute empty:h-0"
  >
    {count > 0 ? (
      <Button
        className="pointer-events-auto"
        onClick={onReveal}
        size="pill"
        variant="floating"
      >
        {count === 1 ? "1 new comment" : `${count} new comments`}
        <ArrowDownIcon data-icon="inline-end" />
      </Button>
    ) : null}
  </div>
);

export const IssueTimeline = ({
  editable,
  issue,
  project,
}: {
  editable: boolean;
  issue: Issue;
  project: ProjectDetail;
}) => {
  const heading = useId();
  const me = useMe().data;
  const timeline = useQuery(timelineQuery(issue));

  const { arrived, held, isHeld, reveal, timelineId } = useHeldComments(
    issue.id,
    timeline.data,
    me?.id
  );

  const [earlier, setEarlier] = useState<{
    from: number;
    issueId: string;
  } | null>(null);

  const items = activityFeed(
    timeline.data?.events ?? [],
    (timeline.data?.comments ?? []).filter((comment) => !isHeld(comment))
  );

  const from =
    earlier?.issueId === issue.id
      ? earlier.from
      : itemTime(items.at(-recentItems));

  if (timeline.data !== undefined && earlier?.issueId !== issue.id) {
    setEarlier({ from, issueId: issue.id });
  }

  const shown = items.filter((item) => itemTime(item) >= from);
  const hidden = items.length - shown.length;

  const feed = runs(shown);

  return (
    <section
      aria-labelledby={heading}
      className="flex flex-col gap-4 border-t pt-5"
    >
      <h2 className="text-prose leading-5.75 font-semibold" id={heading}>
        Activity
      </h2>
      {timeline.isPending ? (
        <div aria-busy className="skeleton-delay flex flex-col gap-2">
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : (
        <>
          {hidden > 0 ? (
            <Button
              className="-ml-1.5 self-start"
              onClick={() => {
                setEarlier({ from: -Infinity, issueId: issue.id });
              }}
              size="sm"
              variant="ghost"
            >
              <ArrowUpIcon data-icon="inline-start" />
              Show {hidden} earlier
            </Button>
          ) : null}
          <ol className="flex flex-col gap-3">
            {feed.map((entry) =>
              Array.isArray(entry) ? (
                <li key={entry[0]?.id}>
                  <ol className="before:bg-border relative before:absolute before:inset-y-3 before:left-2.5 before:w-px">
                    {entry.map((item) => (
                      <EventRow item={item} key={item.id} project={project} />
                    ))}
                  </ol>
                </li>
              ) : (
                <CommentItem
                  arrived={arrived(entry)}
                  comment={entry}
                  issue={issue}
                  key={entry.id}
                  own={editable && entry.author.id === me?.id}
                />
              )
            )}
          </ol>
        </>
      )}
      {timeline.isPending ? null : (
        <div aria-hidden className="-mt-4" data-timeline-end={timelineId} />
      )}
      {timeline.isPending ? null : (
        <NewComments count={held.length} onReveal={reveal} />
      )}
      {editable && !timeline.isPending ? (
        <div data-composer={timelineId}>
          <CommentBox issue={issue} />
        </div>
      ) : null}
    </section>
  );
};

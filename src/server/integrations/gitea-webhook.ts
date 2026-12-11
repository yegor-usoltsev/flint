import { createHmac, timingSafeEqual } from "node:crypto";

import { Data, Effect, Schema } from "effect";

import { issueMessage } from "~/contract/errors";
import type { GitLink } from "~/lib/api-types";
import { Config } from "~/server/config";
import { Db, sql } from "~/server/db/db";
import { errorResponse, readLimited } from "~/server/http/plain";
import { Realtime } from "~/server/realtime/hub";
import { startServerRuntime } from "~/server/server-runtime";

const maxPayloadBytes = 5 * 1024 * 1024;

const RepositorySchema = Schema.Struct({
  full_name: Schema.String,
  html_url: Schema.String,
});

const CommitSchema = Schema.Struct({
  author: Schema.Struct({
    name: Schema.String,
    username: Schema.optionalKey(Schema.String),
  }),
  id: Schema.String,
  message: Schema.String,
  timestamp: Schema.String,
  url: Schema.String,
});

const nullish = <S extends Schema.Top>(schema: S) =>
  Schema.optionalKey(Schema.NullOr(schema));

const PushSchema = Schema.Struct({
  after: Schema.String,
  commits: nullish(Schema.Array(CommitSchema)),
  pusher: nullish(Schema.Struct({ login: Schema.String })),
  ref: Schema.String,
  repository: RepositorySchema,
  total_commits: Schema.optionalKey(Schema.Number),
});

const RefSchema = Schema.Struct({
  ref: Schema.String,
  ref_type: Schema.String,
  repository: RepositorySchema,
  sender: nullish(Schema.Struct({ login: Schema.String })),
});

const PullRequestSchema = Schema.Struct({
  number: Schema.Number,
  pull_request: Schema.Struct({
    body: nullish(Schema.String),
    draft: Schema.optionalKey(Schema.Boolean),
    head: Schema.Struct({ ref: Schema.String, sha: Schema.String }),
    html_url: Schema.String,
    merged: Schema.optionalKey(Schema.Boolean),
    state: Schema.String,
    title: Schema.String,
    updated_at: Schema.String,
    user: Schema.Struct({ login: Schema.String }),
  }),
  repository: RepositorySchema,
});

const StatusSchema = Schema.Struct({
  context: Schema.String,
  description: nullish(Schema.String),
  id: Schema.Number,
  repository: RepositorySchema,
  sha: Schema.String,
  state: Schema.Literals([
    "error",
    "failure",
    "pending",
    "skipped",
    "success",
    "warning",
  ]),
  target_url: nullish(Schema.String),
  updated_at: Schema.String,
});

type Repository = typeof RepositorySchema.Type;

class InvalidPayload extends Data.TaggedError("InvalidPayload")<{
  readonly message: string;
}> {}

const parse =
  <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  (payload: string) =>
    Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(payload).pipe(
      Effect.mapError(
        (failure) =>
          new InvalidPayload({ message: issueMessage(failure.issue) })
      )
    );

interface IssueRef {
  id: string;
  key: string;
  projectId: string;
  workspaceId: string;
}

interface LinkInput {
  authorLogin: string | null;
  externalId: string;
  headSha?: string | null;
  kind: GitLink["kind"];
  occurredAt: string;
  ref?: string | null;
  state: GitLink["state"];
  title: string;
  url: string;
}

interface Outcome {
  issues: IssueRef[];
  note: string | null;
  status: "ignored" | "processed";
}

const ignored: Outcome = { issues: [], note: null, status: "ignored" };

const keyMatcher = Effect.fn("keyMatcher")(function* () {
  const db = yield* Db;
  const projects = yield* db<{ key: string }>`select key from projects`;

  const pattern = new RegExp(
    `(?<![a-z0-9])(${projects.map(({ key }) => key).join("|")})-(\\d{1,9})(?![a-z0-9])`,
    "giu"
  );

  return (text: string) =>
    projects.length === 0
      ? []
      : [...text.matchAll(pattern)].map(
          ([, key = "", number = ""]) =>
            `${key.toUpperCase()}-${Number(number)}`
        );
});

const ownerStripper = Effect.fn("ownerStripper")(function* () {
  const db = yield* Db;

  const users = yield* db<{ username: string }>`
    select lower(username) as username from users
  `;

  const usernames = new Set(users.map(({ username }) => username));

  return (ref: string) => {
    const [owner = "", ...rest] = ref.split("/");

    return rest.length > 0 && usernames.has(owner.toLowerCase())
      ? rest.join("/")
      : ref;
  };
});

const linkIssues = Effect.fn("linkIssues")(function* (
  repo: Repository,
  items: { link: LinkInput; refs: string[]; texts: string[] }[]
) {
  const db = yield* Db;
  const match = yield* keyMatcher();
  const stripOwner = yield* ownerStripper();

  const keyed = items.map(({ link, refs, texts }) => ({
    keys: new Set([...texts, ...refs.map(stripOwner)].flatMap(match)),
    link,
  }));

  const keys = [...new Set(keyed.flatMap((item) => [...item.keys]))];

  if (keys.length === 0) {
    return [];
  }

  const issues = yield* db<IssueRef>`
    select i.id, p.key || '-' || i.number as key,
      i.project_id as "projectId", p.workspace_id as "workspaceId"
    from issues i join projects p on p.id = i.project_id
    where p.key || '-' || i.number = any(${sql.array(keys, "text")})
  `;

  const rows = keyed.flatMap(({ keys: itemKeys, link }) =>
    issues.flatMap((issue) =>
      itemKeys.has(issue.key)
        ? [
            {
              author_login: link.authorLogin,
              external_id: link.externalId,
              head_sha: link.headSha ?? null,
              id: Bun.randomUUIDv7(),
              issue_id: issue.id,
              kind: link.kind,
              occurred_at: link.occurredAt,
              ref: link.ref ?? null,
              repo_full_name: repo.full_name,
              repo_url: repo.html_url,
              state: link.state,
              title: link.title,
              url: link.url,
            },
          ]
        : []
    )
  );

  if (rows.length === 0) {
    return [];
  }

  yield* db`
    insert into git_links ${sql(rows)}
    on conflict (issue_id, kind, repo_full_name, external_id) do update set
      url = excluded.url, title = excluded.title, state = excluded.state,
      head_sha = case
        when git_links.kind = 'commit' and git_links.ref is distinct from excluded.ref
          then git_links.head_sha
        else coalesce(excluded.head_sha, git_links.head_sha)
      end,
      ref = coalesce(git_links.ref, excluded.ref),
      author_login = coalesce(excluded.author_login, git_links.author_login),
      occurred_at = excluded.occurred_at, updated_at = now()
    where excluded.occurred_at >= git_links.occurred_at
  `;

  const linked = new Set(rows.map((row) => row.issue_id));

  return issues.filter((issue) => linked.has(issue.id));
});

const branchUrl = (repo: Repository, branch: string) =>
  `${repo.html_url}/src/branch/${branch.split("/").map(encodeURIComponent).join("/")}`;

const branchLink = (
  repo: Repository,
  branch: string,
  authorLogin: string | null
): LinkInput => ({
  authorLogin,
  externalId: branch,
  kind: "branch",
  occurredAt: new Date().toISOString(),
  state: null,
  title: branch,
  url: branchUrl(repo, branch),
});

const deleteBranch = Effect.fn("deleteBranch")(function* (
  repo: Repository,
  branch: string
) {
  const db = yield* Db;

  const issues = yield* db<IssueRef>`
    update git_links g set state = 'deleted', updated_at = now()
    from issues i join projects p on p.id = i.project_id
    where g.issue_id = i.id and g.kind = 'branch'
      and g.repo_full_name = ${repo.full_name} and g.external_id = ${branch}
    returning i.id, p.key || '-' || i.number as key,
      i.project_id as "projectId", p.workspace_id as "workspaceId"
  `;

  return { issues, note: null, status: "processed" } satisfies Outcome;
});

const handlePush = Effect.fn("handlePush")(function* (
  push: typeof PushSchema.Type
) {
  const db = yield* Db;

  if (!push.ref.startsWith("refs/heads/")) {
    return ignored;
  }

  const branch = push.ref.slice("refs/heads/".length);

  if (/^0+$/u.test(push.after)) {
    return yield* deleteBranch(push.repository, branch);
  }

  const pushed = push.commits ?? [];

  const commits = pushed.map((commit) => ({
    link: {
      authorLogin:
        commit.author.username === undefined || commit.author.username === ""
          ? null
          : commit.author.username,
      externalId: commit.id,
      headSha: push.after,
      kind: "commit" as const,
      occurredAt: commit.timestamp,
      ref: branch,
      state: null,
      title: commit.message.split("\n", 1)[0] ?? "",
      url: commit.url,
    },
    refs: [branch],
    texts: [commit.message],
  }));

  const [issues, moved] = yield* Effect.all([
    linkIssues(push.repository, [
      {
        link: branchLink(push.repository, branch, push.pusher?.login ?? null),
        refs: [branch],
        texts: [],
      },
      ...commits,
    ]),
    db<IssueRef>`
      update git_links g set head_sha = ${push.after}, updated_at = now()
      from issues i join projects p on p.id = i.project_id
      where g.issue_id = i.id and g.kind = 'commit'
        and g.repo_full_name = ${push.repository.full_name} and g.ref = ${branch}
        and g.head_sha is distinct from ${push.after}
      returning i.id, p.key || '-' || i.number as key,
        i.project_id as "projectId", p.workspace_id as "workspaceId"
    `,
  ]);

  const skipped = (push.total_commits ?? 0) - pushed.length;

  return {
    issues: [...issues, ...moved],
    note: skipped > 0 ? `${skipped} commits not scanned` : null,
    status: "processed",
  } satisfies Outcome;
});

const pullRequestState = ({
  draft = false,
  merged = false,
  state,
}: (typeof PullRequestSchema.Type)["pull_request"]) => {
  if (merged) {
    return "merged";
  }

  if (state === "closed") {
    return "closed";
  }

  return draft ? "draft" : "open";
};

const handlePullRequest = Effect.fn("handlePullRequest")(function* ({
  number,
  pull_request: pr,
  repository,
}: typeof PullRequestSchema.Type) {
  const db = yield* Db;

  const link: LinkInput = {
    authorLogin: pr.user.login,
    externalId: String(number),
    headSha: pr.head.sha,
    kind: "pull_request",
    occurredAt: pr.updated_at,
    state: pullRequestState(pr),
    title: pr.title,
    url: pr.html_url,
  };

  const newest = yield* db<{ number: string }>`
    insert into pull_request_snapshots (repo_full_name, number, updated_at)
    values (${repository.full_name}, ${link.externalId}, ${link.occurredAt})
    on conflict (repo_full_name, number) do update
      set updated_at = excluded.updated_at
      where excluded.updated_at >= pull_request_snapshots.updated_at
    returning number
  `;

  if (newest.length === 0) {
    return { issues: [], note: null, status: "processed" } satisfies Outcome;
  }

  const linked = yield* linkIssues(repository, [
    { link, refs: [pr.head.ref], texts: [pr.title, pr.body ?? ""] },
  ]);

  const unlinked = yield* db<IssueRef>`
    delete from git_links g
    using issues i join projects p on p.id = i.project_id
    where g.issue_id = i.id and g.kind = 'pull_request'
      and g.repo_full_name = ${repository.full_name}
      and g.external_id = ${link.externalId}
      and g.issue_id <> all(${sql.array(
        linked.map((issue) => issue.id),
        "uuid"
      )})
    returning i.id, p.key || '-' || i.number as key,
      i.project_id as "projectId", p.workspace_id as "workspaceId"
  `;

  return {
    issues: [...linked, ...unlinked],
    note: null,
    status: "processed",
  } satisfies Outcome;
});

const handleStatus = Effect.fn("handleStatus")(function* (
  status: typeof StatusSchema.Type
) {
  const db = yield* Db;
  const repo = status.repository.full_name;

  const stored = yield* db<{ sha: string }>`
    insert into commit_statuses (
      repo_full_name, sha, context, state, target_url, description,
      updated_at, gitea_id
    ) values (
      ${repo}, ${status.sha}, ${status.context}, ${status.state},
      ${status.target_url ?? ""}, ${status.description ?? ""}, ${status.updated_at},
      ${status.id}
    )
    on conflict (repo_full_name, sha, context) do update set
      state = excluded.state, target_url = excluded.target_url,
      description = excluded.description, updated_at = excluded.updated_at,
      gitea_id = excluded.gitea_id
    where excluded.gitea_id > commit_statuses.gitea_id
    returning sha
  `;

  if (stored.length === 0) {
    return ignored;
  }

  const issues = yield* db<IssueRef>`
    select distinct i.id, p.key || '-' || i.number as key,
      i.project_id as "projectId", p.workspace_id as "workspaceId"
    from git_links g
    join issues i on i.id = g.issue_id
    join projects p on p.id = i.project_id
    where g.repo_full_name = ${repo} and (
      (g.kind = 'commit' and ${status.sha} in (g.external_id, g.head_sha))
      or (g.kind = 'pull_request' and g.head_sha = ${status.sha})
    )
  `;

  return { issues, note: null, status: "processed" } satisfies Outcome;
});

const lockRepository = (repository: Repository) =>
  Effect.flatMap(
    Db,
    (db) =>
      db`select pg_advisory_xact_lock(hashtextextended('gitea:' || ${repository.full_name}, 0))`
  );

const processEvent = Effect.fn("processEvent")(function* (
  event: string,
  payload: string
) {
  if (event === "push") {
    const push = yield* parse(PushSchema)(payload);

    yield* lockRepository(push.repository);

    return yield* handlePush(push);
  }

  if (event === "pull_request") {
    const pullRequest = yield* parse(PullRequestSchema)(payload);

    yield* lockRepository(pullRequest.repository);

    return yield* handlePullRequest(pullRequest);
  }

  if (event === "status") {
    const status = yield* parse(StatusSchema)(payload);

    yield* lockRepository(status.repository);

    return yield* handleStatus(status);
  }

  if (event !== "create" && event !== "delete") {
    return ignored;
  }

  const ref = yield* parse(RefSchema)(payload);

  if (ref.ref_type !== "branch") {
    return ignored;
  }

  yield* lockRepository(ref.repository);

  if (event === "delete") {
    return yield* deleteBranch(ref.repository, ref.ref);
  }

  const issues = yield* linkIssues(ref.repository, [
    {
      link: branchLink(ref.repository, ref.ref, ref.sender?.login ?? null),
      refs: [ref.ref],
      texts: [],
    },
  ]);

  return { issues, note: null, status: "processed" } satisfies Outcome;
});

const isSigned = (
  secret: string,
  body: Uint8Array,
  signature: string | null
) => {
  const expected = createHmac("sha256", secret).update(body).digest();
  const given = Buffer.from(signature ?? "", "hex");

  return given.length === expected.length && timingSafeEqual(given, expected);
};

const deliver = Effect.fn("deliver")(function* (
  deliveryId: string,
  event: string,
  payload: string
) {
  const outcome = yield* Db.transaction(
    Effect.gen(function* () {
      const db = yield* Db;

      const fresh = yield* db<{ delivery_id: string }>`
        insert into webhook_deliveries (delivery_id, event, status)
        values (${deliveryId}, ${event}, 'processing')
        on conflict (delivery_id) do update set status = 'processing', error = null
        where webhook_deliveries.status = 'failed'
        returning delivery_id
      `;

      if (fresh.length === 0) {
        return null;
      }

      const result: Outcome = yield* processEvent(event, payload);

      yield* db`
        update webhook_deliveries set status = ${result.status}, error = ${result.note}
        where delivery_id = ${deliveryId}
      `;

      yield* Db.afterCommit(
        Effect.forEach(
          new Map(result.issues.map((issue) => [issue.id, issue])).values(),
          (issue) =>
            Realtime.publish(issue.workspaceId, {
              entity: "issue",
              id: issue.id,
              projectId: issue.projectId,
            }),
          { discard: true }
        )
      );

      return result;
    })
  );

  return outcome === null
    ? Response.json({ status: "duplicate" })
    : Response.json({ status: outcome.status });
});

const recordFailure = Effect.fn("recordFailure")(function* (
  deliveryId: string,
  event: string,
  message: string
) {
  const db = yield* Db;

  yield* db`
    insert into webhook_deliveries (delivery_id, event, status, error)
    values (${deliveryId}, ${event}, 'failed', ${message})
    on conflict (delivery_id) do update set status = 'failed', error = excluded.error
    where webhook_deliveries.status = 'failed'
  `;
});

export const receiveGiteaWebhook = async ({
  request,
}: {
  request: Request;
}) => {
  const [runtime, body] = await Promise.all([
    startServerRuntime(),
    readLimited(request, maxPayloadBytes),
  ]);

  const { gitea } = await runtime.runPromise(Config);

  if (body === null) {
    return errorResponse(413, "too_large", "Payload too large");
  }

  if (
    !isSigned(
      gitea.webhookSecret,
      body,
      request.headers.get("x-gitea-signature")
    )
  ) {
    return errorResponse(401, "unauthorized", "Invalid signature");
  }

  const deliveryId = request.headers.get("x-gitea-delivery") ?? "";
  const event = request.headers.get("x-gitea-event") ?? "";
  const payload = new TextDecoder().decode(body);

  if (deliveryId === "") {
    return errorResponse(400, "invalid_request", "Missing X-Gitea-Delivery");
  }

  return await runtime.runPromise(
    deliver(deliveryId, event, payload).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          const [failure] = cause.reasons.flatMap((reason) =>
            reason._tag === "Fail" ? [reason.error] : []
          );

          const message =
            failure instanceof Error
              ? failure.message
              : "Webhook processing failed";

          yield* Effect.logError("Gitea webhook failed", {
            cause,
            deliveryId,
            event,
          });
          yield* recordFailure(deliveryId, event, message).pipe(
            Effect.catchCause((recordCause) =>
              Effect.logError("Recording a failed webhook failed", recordCause)
            )
          );

          return failure instanceof InvalidPayload
            ? errorResponse(400, "invalid_request", failure.message)
            : errorResponse(500, "internal", "Webhook processing failed");
        })
      )
    )
  );
};

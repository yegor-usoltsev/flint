# Self-hosting

Flint runs as one container per database, next to PostgreSQL 18 with pgvector (such as `pgvector/pgvector:pg18`), a private S3-compatible bucket and Gitea:

```sh
docker run -d --name flint -p 3000:3000 --env-file flint.env yusoltsev/flint:latest
```

The image is also on `ghcr.io/yegor-usoltsev/flint`. Each start applies pending migrations (the first creates the `vector` extension), and `/api/health` answers 200 when PostgreSQL and the bucket are reachable, 503 otherwise. It checks them at most once every two seconds, so frequent probes do not run up bucket requests.

Flint deletes bucket objects only through the table `object_deletions`. A database trigger queues the key of every deleted attachment, whatever deleted it (an attachment, an issue, a page, a project or a workspace), and an upload records its key there before it writes the object, so an upload that dies leaves a queued key instead of an untracked object. Right after a commit, and again every `FLINT_STORAGE_SWEEP_CRON`, Flint deletes queued objects that no attachment references: deletion keys at once, upload keys after an hour. It deletes the objects outside any transaction, keeps a failed deletion queued with its error and retries it on the next sweep. The sweep also deletes unlinked uploads of a new issue that was never created after `FLINT_DRAFT_UPLOAD_RETENTION_DAYS`. It never lists the bucket, so deployments with separate databases can share one. A key is never reused, and an attachment is saved only while its upload's queue entry is still live, so several containers can share one database; an upload whose row is not saved within an hour of its start may lose its queue entry to the next storage drain, and only then fails with 503, so the user has to send the file again; one that saves before a drain takes the entry still succeeds. Objects older than this release that no attachment references are not in the queue; `docker exec flint bun dist/storage-orphans.js` lists every object this database does not know (`--prefix=<workspace id>/` limits it to one workspace). Objects of another deployment that shares the bucket appear in that list too, so deleting needs both `--delete` and `--bucket-belongs-to-this-deployment`; pass the second only when no other database stores files in the bucket.

Put a reverse proxy in front that terminates TLS and serves HTTP/2, because browsers without SharedWorker open an event stream per tab, kept for 30 seconds after the tab is hidden, and can exhaust the six HTTP/1.1 connections per host. Do not buffer `/api/v1/workspaces/*/stream`, and keep idle connections open longer than its 5-second pings. Have the proxy send `Strict-Transport-Security: max-age=31536000`, so browsers stop trying plain HTTP after the first visit; add `includeSubDomains` only when every subdomain serves HTTPS.

Flint serves its scripts and styles precompressed with Brotli or gzip and gzips JSON API responses over 1 KB, so the proxy needs no compression of its own. If it compresses anyway, such as Caddy's `encode` or nginx's `gzip on`, it passes these through and compresses only the HTML pages; Caddy's `encode` flushes each event of the stream, and nginx's default `gzip_types` leaves the stream alone.

With an `https` `FLINT_APP_URL`, the session and sign-in cookies carry the `__Host-` prefix, so a page on a sibling subdomain, such as Gitea's, cannot plant its own session in Flint. A sign-in from before this change keeps working from its old cookie until it expires.

Each account gets about `FLINT_SEARCH_EMBEDDINGS_PER_MINUTE` query embeddings a minute, after which search falls back to full text until the allowance refills. It can run `FLINT_UPLOADS_PER_USER` uploads at once and hold `FLINT_STREAMS_PER_USER` event streams open, after which new ones answer 429 and retry until one closes. Each container reads four upload bodies at a time, so further uploads wait their turn, and resizes images in turns between accounts. JSON request bodies stop at 4 MB, and an API request with a body needs `Content-Type: application/json`. Flint counts all of this in memory per container, so limit anonymous traffic at the reverse proxy.

Instance admins administer every workspace, including ones created later. Set `FLINT_INSTANCE_ADMINS` to their Gitea usernames; nobody else becomes one. Flint compares each name with the username an account had at its latest sign-in, so update the list when an admin renames their Gitea account. Without `FLINT_INSTANCE_ADMINS`, the first account to sign in becomes the only instance admin, so sign in right after deployment, before anyone else on your Gitea can.

## Gitea

Flint needs a Gitea OAuth2 application and a system webhook. From a clone of this repository, after `bun install`, the bootstrap script creates or updates both, using a site admin token with `write:admin` and `write:user`:

```sh
GITEA_URL=https://gitea.example.com GITEA_ADMIN_TOKEN=<token> \
FLINT_APP_URL=https://flint.example.com GITEA_WEBHOOK_SECRET=<random secret> \
bun run gitea:bootstrap
```

It writes `GITEA_CLIENT_ID` and `GITEA_CLIENT_SECRET` to `.env.local` for you to copy into Flint's environment. Gitea shows a secret only once, so the script recreates the application if `.env.local` lacks it. `GITEA_WEBHOOK_URL` overrides the webhook's target.

By hand, create a confidential OAuth2 application with the redirect URI `https://flint.example.com/api/auth/callback`, and under **Site Administration → Integrations → Webhooks** add a Gitea webhook to `https://flint.example.com/api/webhooks/gitea` with content type `application/json`, your secret and the events Push, Create, Delete, Pull Request and Status.

In Gitea's `app.ini`, raise `[ui] FEED_MAX_COMMIT_NUM` (the local stack uses 50), because a push event carries only that many commits and Flint never sees the rest. If Flint's host resolves to a private address, add it to `[security] ALLOWED_HOST_LIST`, or Gitea refuses to deliver webhooks to it.

Gitea may deliver webhook events out of order or twice, and Flint ends in the same state whatever the order, because it orders a branch's pushes by their `before` and `after` commits. Two cases stay undecidable from the payloads: create and delete events carry no time, so Flint counts deletions against creations (a branch restored in Gitea is live again, and a create or delete redelivered by hand counts once more) and when the recorded pushes do not prove the head of the branch's current life (a branch forced back to an earlier commit, or deleted and created again after it was pushed, unless it was restored at the commit it ended on) the branch and its commits show no head and no CI for as long as the branch keeps that name, since later deliveries cannot tell its lives apart; its pull requests keep their own head and CI, and a branch from before this release that no push has reached since keeps the head it showed, and a commit pushed to several branches is shown on the branch whose push it headed, otherwise on the alphabetically first.

### Members

Adding a member looks the username up in Gitea's API without credentials and ties the invite to that account, so only it joins, under whatever name it signs in. If Gitea hides the account from anonymous visitors (`[service] REQUIRE_SIGNIN_VIEW`, or a private or limited profile), only someone who has already signed in to Flint can be added.

Upgrading to migration `0006_invites_by_gitea_id.sql` moves pending invites, which held only a username, into `legacy_invites`; list them with `select w.slug, l.gitea_username, l.role, l.created_at from legacy_invites l join workspaces w on w.id = l.workspace_id;`. Re-inviting each name in Settings › Members ties the invite to that Gitea account.

### How links work

An issue key such as `ENG-12` in a branch name (`feature/eng-12-fix` counts), commit message, or pull request title or body links that item to the issue, with the pull request's state and CI statuses. Every repository on the instance counts. Flint itself never writes to Gitea or changes an issue's status.

For links back from Gitea, the same admin token sets an external issue tracker on owners (all their current repositories) or single repositories; Gitea then links keys in brackets, such as `[ENG-12]`. This hides a repository's own issues, including Renovate's Dependency Dashboard.

```sh
GITEA_URL=https://gitea.example.com GITEA_ADMIN_TOKEN=<token> \
FLINT_APP_URL=https://flint.example.com bun run gitea:external-tracker acme alice/website
```

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `FLINT_APP_URL` | required | Public origin, such as `https://flint.example.com` |
| `DATABASE_URL` | required | PostgreSQL URL |
| `GITEA_URL` | required | Gitea as Flint's server reaches it |
| `GITEA_PUBLIC_URL` | required | Gitea as browsers reach it |
| `GITEA_CLIENT_ID`, `GITEA_CLIENT_SECRET` | required | OAuth2 application |
| `GITEA_WEBHOOK_SECRET` | required | Webhook secret |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | required | Attachment storage |
| `S3_REGION` | `auto` | Bucket region |
| `FLINT_INSTANCE_ADMINS` | empty | Gitea usernames of the instance admins, separated by commas; when empty, the first account to sign in becomes one |
| `FLINT_MAX_UPLOAD_BYTES` | `26214400` (25 MB) | Largest attachment, at least 1 MB; Bun caps request bodies at 128 MB |
| `FLINT_TRASH_RETENTION_DAYS` | `30` | Days before deleted issues and pages are purged |
| `FLINT_DRAFT_UPLOAD_RETENTION_DAYS` | `30` | Days to keep uploads of a new issue that was never created; browsers keep its draft 30 days regardless |
| `FLINT_SESSION_LIFETIME_DAYS` | `30` | Days a sign-in lasts |
| `FLINT_TRASH_PURGE_CRON` | `0 0 * * *` | When the trash is purged |
| `FLINT_STORAGE_SWEEP_CRON` | `1 0 * * 0` | When orphaned uploads are deleted |
| `OPENROUTER_API_KEY` | empty | Turns on semantic search; issue and page text and search queries go to the provider |
| `OPENROUTER_API_URL` | `https://openrouter.ai/api/v1` | OpenAI-compatible `/embeddings` API |
| `FLINT_EMBEDDING_MODEL` | `perplexity/pplx-embed-v1-0.6b` | Must return 1024 dimensions |
| `FLINT_EMBEDDING_TIMEOUT_MS` | `30000` | Embeddings request timeout while indexing |
| `FLINT_SEARCH_EMBEDDING_TIMEOUT_MS` | `1500` | How long search waits for semantic results before returning full-text ones |
| `FLINT_SEARCH_EMBEDDINGS_PER_MINUTE` | `300` | Query embeddings per account and minute; the search box asks for one per typed character |
| `TYPESAFE_API_KEY` | empty | Turns on Jev, which suggests an issue's priority and labels on request; the issue's title and description, the project and the workspace's label names go to TypeSafe |
| `FLINT_UPLOADS_PER_USER` | `4` | Uploads an account can run at once; more answer 429 |
| `FLINT_STREAMS_PER_USER` | `20` | Live-update streams an account can hold open; more answer 429 |
| `FLINT_WEBHOOK_PRIVATE_ORIGINS` | empty | Origins separated by commas, such as `http://automation.internal:8080`, that [webhooks](webhooks.md#addresses) may reach although they are private or do not use https |
| `PORT` | `3000` | Listening port |

Versions up to 0.1.3 used other names for most of these; [Upgrading](#upgrading-to-020) lists them. A server that still has an old name set stops at startup and names the replacement.

Cron schedules use the container's time zone, UTC unless `TZ` is set. They take the syntax of `Bun.cron`: five fields (minute, hour, day of month, month, day of week; `7` and `SUN` both mean Sunday) or a nickname such as `@daily`, `@weekly` or `@hourly`; a six-field form with seconds is rejected. A schedule that does not parse, or never fires (`0 0 31 2 *`), stops startup and names its variable. After setting `OPENROUTER_API_KEY` or changing the model, embed existing content once with `docker exec flint bun dist/embeddings-backfill.js`. Semantic ranking is exact, so its cost grows with a workspace's content.

## Upgrading to 0.2.0

Version 0.2.0 renames environment variables, adds migrations `0010_object_deletions.sql` and `0011_git_branches.sql` and tightens the HTTP API. Take a database dump first. Roll the new image out together with the new variable names: a container that still has an old name set stops at startup with a message naming the replacement, and the previous version ignores the new names.

| Old name                       | New name                             |
| ------------------------------ | ------------------------------------ |
| `APP_URL`                      | `FLINT_APP_URL`                      |
| `DRAFT_UPLOAD_RETENTION_DAYS`  | `FLINT_DRAFT_UPLOAD_RETENTION_DAYS`  |
| `EMBEDDING_API_KEY`            | `OPENROUTER_API_KEY`                 |
| `EMBEDDING_API_URL`            | `OPENROUTER_API_URL`                 |
| `EMBEDDING_MODEL`              | `FLINT_EMBEDDING_MODEL`              |
| `EMBEDDING_TIMEOUT_MS`         | `FLINT_EMBEDDING_TIMEOUT_MS`         |
| `INSTANCE_ADMINS`              | `FLINT_INSTANCE_ADMINS`              |
| `JEV_API_KEY`                  | `TYPESAFE_API_KEY`                   |
| `MAX_UPLOAD_BYTES`             | `FLINT_MAX_UPLOAD_BYTES`             |
| `SEARCH_EMBEDDINGS_PER_MINUTE` | `FLINT_SEARCH_EMBEDDINGS_PER_MINUTE` |
| `SEARCH_EMBEDDING_TIMEOUT_MS`  | `FLINT_SEARCH_EMBEDDING_TIMEOUT_MS`  |
| `SESSION_LIFETIME_DAYS`        | `FLINT_SESSION_LIFETIME_DAYS`        |
| `STORAGE_SWEEP_CRON`           | `FLINT_STORAGE_SWEEP_CRON`           |
| `STREAMS_PER_USER`             | `FLINT_STREAMS_PER_USER`             |
| `TRASH_PURGE_CRON`             | `FLINT_TRASH_PURGE_CRON`             |
| `TRASH_RETENTION_DAYS`         | `FLINT_TRASH_RETENTION_DAYS`         |
| `UPLOADS_PER_USER`             | `FLINT_UPLOADS_PER_USER`             |

`DATABASE_URL`, `GITEA_*`, `S3_*` and `PORT` keep their names. Values are validated at startup, and the container stops with one line per problem, such as `FLINT_MAX_UPLOAD_BYTES: must be at least 1048576 (1 MB)`.

Migration `0010` adds the `object_deletions` queue, a trigger on `attachments` that queues the key of a deleted row, and a trigger that saves a new attachment only while its upload's queue entry is live. It changes no existing row. The previous version never records an upload in the queue, so after going back to it every upload fails until you remove both migrations; run this in the Flint database before starting the old image:

```sql
begin;
drop trigger if exists attachments_claim_storage_key on attachments;
drop trigger if exists attachments_queue_deletion on attachments;
drop function if exists claim_storage_key(), queue_attachment_deletion();
drop table if exists object_deletions, git_branch_moves, git_branch_counts;
delete from schema_migrations
where name in ('0010_object_deletions.sql', '0011_git_branches.sql');
commit;
```

Upgrading again then applies both migrations anew. Objects that were queued but not yet deleted when you ran it stay in the bucket; `storage-orphans.js` lists them. The SQL also drops the recorded branch pushes: upgrading again counts each branch link as created once, and deleted when it shows deleted, and keeps the head each link shows, so only a late redelivery of a push from before the downgrade can still show an outdated head. To keep the history, save it first with `pg_dump --data-only --table=git_branch_moves --table=git_branch_counts` and, after upgrading again, run `truncate git_branch_moves, git_branch_counts` and load the file; skip that if Gitea created or deleted branches while the old version ran, because the saved counts do not include those events.

Migration `0011` adds two tables in which Flint records the pushes, creations and deletions of each branch, so late webhook deliveries cannot move a branch head back or revive a deleted branch; it counts every existing branch link as created once, and deleted once when it shows as deleted, and changes no existing row.

On SIGTERM Flint finishes the writes that are running and waits at most ten seconds; after that the process exits and a transaction still open rolls back. An upload cut off between its S3 put and its commit then leaves an object without a row, and a sweep more than an hour later removes it. A committed row never lacks its object.

Changes for API clients and the CLI:

- A request with a body must send `Content-Type: application/json` (uploads send `multipart/form-data`); anything else answers `415` with `error.code` `unsupported_media_type`.
- An upload without a `Content-Length` header answers `411` `length_required`.
- A rejected request answers `400` `invalid_request`, and `error.message` names the first problem in plain words, such as `Title is required` or `limit must be a whole number`.
- Boolean query parameters, such as `counts` on the label list, accept only `true` or `false`, and number parameters, such as `limit`, only whole numbers in their range.
- Every error keeps the shape `{"error": {"code": "…", "message": "…"}}` (a `409` also carries `current`), and `Cache-Control: no-store` is set on API responses.
- The live-update stream, `GET /api/v1/workspaces/<slug>/stream`, ends when its session logs out, its token is revoked, or the member is removed, and a server shutdown closes every stream at once.

# Self-hosting

Flint runs as one container per database, next to PostgreSQL 18 with pgvector (such as `pgvector/pgvector:pg18`), a private S3-compatible bucket and Gitea:

```sh
docker run -d --name flint -p 3000:3000 --env-file flint.env yusoltsev/flint:latest
```

The image is also on `ghcr.io/yegor-usoltsev/flint`. Each start applies pending migrations (the first creates the `vector` extension), and `/api/health` answers 200 when PostgreSQL and the bucket are reachable, 503 otherwise. It checks them at most once every two seconds, so frequent probes do not run up bucket requests.

A deleted attachment's object leaves the bucket right after the commit, whatever deleted the attachment; a failed deletion stays queued in the table `object_deletions` and is retried on every `FLINT_STORAGE_SWEEP_CRON`. The sweep also deletes unlinked uploads of a new issue that was never created after `FLINT_DRAFT_UPLOAD_RETENTION_DAYS`, and uploads that died halfway. It never lists the bucket, so deployments with separate databases can share one. `docker exec flint bun dist/storage-orphans.js` lists every object this database does not know, such as those from before version 0.2 (`--prefix=<workspace id>/` limits it to one workspace); `--delete --bucket-belongs-to-this-deployment` deletes them. In a shared bucket the list also holds the objects of the other deployments, so delete only when no other database stores files there.

On SIGTERM Flint finishes the writes that are running and waits at most ten seconds.

Put a reverse proxy in front that terminates TLS and serves HTTP/2, because browsers without SharedWorker open an event stream per tab and can exhaust the six HTTP/1.1 connections per host. Do not buffer `/api/v1/workspaces/*/stream`, and keep idle connections open longer than its 5-second pings. Have the proxy send `Strict-Transport-Security: max-age=31536000`; add `includeSubDomains` only when every subdomain serves HTTPS. Flint compresses its scripts, styles and JSON itself, and a proxy that compresses too, such as Caddy's `encode` or nginx's `gzip on`, does no harm.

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

Gitea may deliver webhooks late, twice or out of order, and Flint ends in the same state; only a create or delete event that you redeliver by hand counts once more. When the recorded pushes do not prove the head of a branch (it was forced back to an earlier commit, or deleted and created again), the branch shows no head and no CI for as long as it keeps its name; its pull requests keep theirs.

### Members

Adding a member looks the username up in Gitea's API without credentials and ties the invite to that account, so only it joins, under whatever name it signs in. If Gitea hides the account from anonymous visitors (`[service] REQUIRE_SIGNIN_VIEW`, or a private or limited profile), only someone who has already signed in to Flint can be added.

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

Cron schedules use the container's time zone, UTC unless `TZ` is set. They take the syntax of `Bun.cron`: five fields (minute, hour, day of month, month, day of week; `7` and `SUN` both mean Sunday) or a nickname such as `@daily`, `@weekly` or `@hourly`; a six-field form with seconds is rejected. A schedule that does not parse, or never fires (`0 0 31 2 *`), stops startup and names its variable. After setting `OPENROUTER_API_KEY` or changing the model, embed existing content once with `docker exec flint bun dist/embeddings-backfill.js`. Semantic ranking is exact, so its cost grows with a workspace's content.

## Upgrading from 0.1

Take a database dump first: restoring it is the way back. Version 0.2.0 renamed most variables, and a server that still has an old name set stops at startup and names the replacement. It also made the API stricter; the [notes of that version](https://github.com/yegor-usoltsev/flint/blob/v0.2.3/docs/self-hosting.md#upgrading-to-020) list those changes and a way back without a dump.

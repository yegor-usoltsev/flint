# Development

[README.md](../README.md#quick-start) starts the stack and [AGENTS.md](../AGENTS.md) lists checks and conventions. [mise](https://mise.jdx.dev) installs Bun and the pre-commit hook.

Docker runs only dependencies; Flint always runs with `bun run dev`. `bun run bootstrap --storage-only` prepares PostgreSQL and S3 for tests, which make one database per checkout: run one `bun test` at a time in a checkout, because two runs truncate each other's tables. Dependency ports are PostgreSQL `4702`, S3 `4703` and its console `4704`, plus Gitea `4701`. `PUBLIC_HOST_BIND` controls their host binding. Webhooks use `host-relay`; its target defaults to `host.docker.internal` and can be overridden with `DEV_SERVER_HOST` in `.env`. Devcontainers pass their own IP instead and check reachability before seeding.

## Worktrees

Only the main checkout runs `bun run bootstrap`: a second stack would take the same ports and rewrite `.env.local`. A worktree links the main checkout's env files and serves on a free port:

```sh
ln -s ../flint/.env ../flint/.env.local .   # paths to the main checkout
bun install
set -a; . ./.env; set +a
export FLINT_APP_URL=http://$PUBLIC_HOST:4710
bun run migrate && bun vite dev --port 4710
```

`bun test` works as is, with a database per checkout. The dev server shares the main checkout's database, and Gitea's webhook reaches only port 4700, so Git activity appears only while the main dev server runs. For separate data, export a new database before starting the dev server, then run `bun run demo` with the same environment in a second terminal:

```sh
docker exec flint-postgres-1 createdb -U flint flint_mine
export DATABASE_URL=postgres://flint:flint@localhost:4702/flint_mine
```

Gitea redirects sign-ins only to port 4700, so on another port insert a session for an existing user, such as the demo's `alice`, `bob` or `carol`. The row stores the SHA-256 of the cookie's token:

```sh
umask 077; T=$(openssl rand -hex 32); H=$(printf %s "$T" | sha256sum | cut -d' ' -f1)
docker exec flint-postgres-1 psql -U flint -d "${DATABASE_URL##*/}" -c "insert into sessions (token_hash, user_id, expires_at) select '$H', id, now() + interval '1 day' from users where username = 'alice'"
agent-browser cookies set flint_session "$T" --url http://$PUBLIC_HOST:4710
```

Delete it afterwards with `delete from sessions where token_hash = '<H>'`.

Every checkout, dev server and test run shares the bucket `flint`. The storage sweep only deletes objects under the workspaces of its own database, so a database copied with `createdb -T` would delete the source's newer files: start a server on such a copy with `FLINT_STORAGE_SWEEP_CRON="0 0 29 2 *"`, and keep tests to keys under their own workspace ids.

## Viewer focus regression check

With `bun run demo` data and an `agent-browser` session signed in as Alice, check that a delayed editor focus cannot steal keyboard input while the viewer opens. The last check catches the command palette opening over the image.

```sh
agent-browser open "http://${PUBLIC_HOST:-localhost}:4700/acme/wiki/getting-started"
agent-browser wait '.tiptap img[alt="Command menu"]'
agent-browser scrollintoview '.tiptap img[alt="Command menu"]'
agent-browser click '.tiptap img[alt="Command menu"]'
agent-browser wait '.pswp--ui-visible'
agent-browser eval 'document.querySelector(".tiptap").focus(); if (!document.activeElement.closest("[role=dialog]")) throw Error("Editor reclaimed focus")'
agent-browser press Control+k
agent-browser eval 'if (document.querySelectorAll("[role=dialog]").length !== 1) throw Error("Shortcut escaped the viewer")'
agent-browser press Escape
```

## Databases from before the final migration 0010

Migrations `0010` to `0014` existed only on the Effect branch and were folded into one final `0010`. A development database that applied the old ones stops `bun run migrate` with the names it does not know. Repair it with:

```sh
docker exec flint-postgres-1 psql -U flint -d "${DATABASE_URL##*/}" -c "drop table if exists object_deletions, pending_prefixes, git_branch_moves, git_branch_deletions, git_branch_counts cascade; drop function if exists queue_attachment_deletion, reject_queued_storage_key, register_deleted_workspace_prefix, claim_storage_key cascade; delete from schema_migrations where name >= '0010'"
bun run migrate
```

`bun test` recreates its own database when it has applied a migration that no longer exists.

## Codespaces

Choose **Code → Codespaces → Create codespace** on the branch, then open port 4700 from **Ports** and sign in as `alice` with the password `password`. The dev container runs the same bootstrap and `bun run dev`, waits for `/api/health` and seeds the demo. Repeated starts reuse one background server; its log and PID are in `tmp/dev-server/`. After pulling, run `bun install --frozen-lockfile`, stop the managed server with `kill -- -"$(cat tmp/dev-server/server.pid)"`, then run `.devcontainer/start.sh`.

The ports are private: their URLs need your GitHub sign-in, so the demo checks Flint at `DEMO_HEALTH_URL=http://localhost:4700` instead of `FLINT_APP_URL`. Pull request code runs with your repository token, so open only pull requests you trust. Stop or delete codespaces at <https://github.com/codespaces>; a short idle timeout and retention period in [your settings](https://github.com/settings/codespaces) keep a forgotten one from using up the free quota.

## Releases

Run the manual `bump.yml` workflow on `main`. It bumps `package.json` and `cli/package.json`, commits `Release vX.Y.Z`, pushes the tag and starts `release.yml`, which publishes the multi-arch image (`vX.Y.Z`, `vX.Y`, `vX`, `latest`), the CLI and a GitHub release listing the commits since the last version. Nothing else starts `release.yml`, so a hand-made tag publishes nothing. Docker Hub needs the `DOCKER_PASSWORD` secret; npm trusts `release.yml` as a publisher.

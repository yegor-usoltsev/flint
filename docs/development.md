# Development

[README.md](../README.md#quick-start) starts the stack. [mise](https://mise.jdx.dev) installs Bun and the pre-commit hook; `mise run check` runs what CI runs, for which `bun run bootstrap --storage-only` prepares PostgreSQL and S3.

Docker runs only the dependencies: Gitea on port `4701`, PostgreSQL on `4702`, S3 on `4703` and its console on `4704`. Gitea reaches the dev server through the container `host-relay`; set `DEV_SERVER_HOST` in `.env` if that machine is not `host.docker.internal`.

`bun run cli:smoke` drives every group of CLI commands as alice against the running app with `bun run demo` data; `FLINT_BIN="node cli/dist/flint.js"` runs the CLI that `bun run cli:build` made instead. Run `scripts/dev/viewer-focus.sh` after a change to the media viewer; its header says what it needs.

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

Every checkout, dev server and test run shares the bucket `flint`. The storage sweep deletes the files of its own database only, but a database copied with `createdb -T` owns the source's files too: start a server on such a copy with `FLINT_STORAGE_SWEEP_CRON="0 0 29 2 *"`.

## Codespaces

Choose **Code → Codespaces → Create codespace** on the branch, then open port 4700 from **Ports** and sign in as `alice` with the password `password`. After pulling, run `bun install --frozen-lockfile`, stop the server with `kill -- -"$(cat tmp/dev-server/server.pid)"` and run `.devcontainer/start.sh`; its log is in the same directory.

The ports are private: their URLs need your GitHub sign-in. Pull request code runs with your repository token, so open only pull requests you trust.

## Releases

Run the manual `bump.yml` workflow on `main`. It commits and tags the new version and starts `release.yml`, which publishes the image, the CLI and a GitHub release. A tag made by hand publishes nothing.

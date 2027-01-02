# Flint

Issue tracker and Markdown wiki on TanStack Start and Bun with Gitea sign-in; the server, the API contract and the CLI run on Effect v4. [docs/development.md](docs/development.md) explains the setup and worktrees. `mise run check` runs what CI runs; most rules here are types, lint rules or tests, and their messages say what to do instead. Work is tracked in the Flint project `FLN`.

## Server

- Every product feature is an endpoint of the contract in `src/contract/`, which the server, the browser and the CLI share. The compiler and the tests ask for the parts of a new endpoint, except for its CLI command and `cli/guide.md`, which `flint skill` prints for agents.
- What lies outside the caller's workspaces answers 404, never 403, so its existence does not leak: look objects up with `src/server/access.ts`.
- Take the database as `const db = yield* Db` inside the effect that queries, so the query joins the open transaction.
- Inside a transaction never call a service that has its own `Db`, such as `ObjectDeletions`: once such transactions hold every connection of the pool, they wait for each other forever.
- What a write causes outside the database (realtime events, closed streams, embeddings, `ObjectDeletions.wake`) runs through `Db.afterCommit`.
- Record the key of an object with `ObjectDeletions.intend` before you put it into S3 and never use a key twice. The sweep never lists the bucket, so an unrecorded object stays until someone runs `bun run storage:orphans`.
- Bun SQL encodes `${value}::jsonb` itself: pass the raw value. Pass arrays as `sql.array(ids, "uuid")`.
- Users see fixed messages for failures of Gitea, OpenRouter and Jev, never the host, status or text of the answer. A column that keeps error text stores `redactText(...)`.
- Any user can become a workspace admin and choose where webhooks go, so request these URLs only through `src/server/webhooks/deliver.ts`: it connects only to addresses it has checked, follows no redirects and keeps nothing of the answer but its status.
- Endpoint functions use `Effect.fn`, so error logs name them; helpers that run on every request use the cheaper `Effect.fnUntraced`.
- Most of what models remember about Effect is v3. Look an API up in `node_modules/effect/dist/*.d.ts` before you use it.

## Browser

- `src/components/ui/` is shadcn `base-nova` on Base UI: add components with `bunx --bun shadcn@latest add` and keep changes to them small, because updates overwrite them.
- A new kind of issue list needs a rule in `src/lib/realtime-cache.ts`, which decides whether an event patches a list or loads it again.
- The React Compiler memoizes plain reads: in render, read module state and the query cache through a hook such as `useSyncExternalStore`.
- TanStack Router keeps scroll positions by place in the DOM. Mark a page's scroller with `data-page-scroll` to start new pages at the top, or give a pane its own `data-scroll-restoration-id`.
- List a new shortcut in `src/components/shortcuts-dialog.tsx`.
- Every page fits a 393 px phone without horizontal scrolling and has no axe violations (`agent-browser a11y`) in both themes.

## Pull requests

cubic reviews every pull request except Renovate's within minutes; CodeRabbit only answers the comment `@coderabbitai review`. Check each finding against the code, fix real defects and decline the rest with one line of evidence. Stop after two rounds and squash-merge when CI is green.

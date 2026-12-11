# Flint

Issue tracker and Markdown wiki on TanStack Start and Bun with Gitea sign-in; the server, API contract and CLI run on Effect v4. [README.md](README.md) covers setup, [docs/](docs) self-hosting and development.

## Workflow

- Track deferred work as Flint issues in Backlog with fitting labels, not `.backlog/` files.
- Only the main checkout runs `bun run bootstrap` and `bun run dev` (port 4700); worktrees link its `.env` and `.env.local` and use another port ([how](docs/development.md#worktrees)). Gitea users `alice` (admin), `bob` and `carol` have the password `password`; `bun run demo` fills the Acme Corp workspace.
- Browser URLs use `PUBLIC_HOST` from `.env` (default `localhost`); dependency ports bind to `PUBLIC_HOST_BIND` (loopback by default). Gitea rejects OrbStack's reserved host IP, so webhooks use `host-relay`; `DEV_SERVER_HOST` overrides its target, and devcontainers pass their own IP (Docker-in-Docker's `host-gateway` need not point there). Vite config reads `.env` with `loadEnv`, not `process.env`.
- The pre-commit hook runs `bun run lint` (tsc and Ultracite; `bun run lint:fix` fixes) on the whole working tree, so parallel writers need separate worktrees.
- `bun test` needs the compose Postgres and makes one database per checkout, so two test runs in the same checkout break each other; run one at a time.
- `bun run cli:smoke` drives every CLI command group as alice in `acme/ENG`, against the running app after `bun run demo`; `FLINT_BIN="node cli/dist/flint.js"` runs the built CLI instead (build it with `bun run cli:build`).

## Pull requests

- CodeRabbit, cubic and Greptile review every non-draft PR except Renovate's within minutes of each push; CodeRabbit allows about 10 reviews an hour. Wait for CI and the reviews, then read their comments with `gh api --paginate repos/{owner}/{repo}/pulls/<n>/comments`. When CodeRabbit's summary stops short of the latest head, comment `@coderabbitai review`.
- Verify each finding against the code. Fix real defects in one commit per round; decline the rest (nits, style, rules the code already follows, speculation) with one line of evidence and resolve the thread. The bots answer replies, so do not argue twice.
- Stop after two fix rounds, as open nits do not block a merge. Merge with `gh pr merge --squash` once CI is green and no comment shows a real defect.

## API and server

- `src/contract/` is the one description of `/api/v1` for the server, the browser and the CLI: Effect `Schema` types, `HttpApiGroup`s and the error classes in `errors.ts`. It imports nothing from `src/server` (lint enforces it). Every product feature is an endpoint there, so the CLI can do what the UI does.
- To add an endpoint: declare it in its group in `src/contract/<domain>.ts` (a new group goes into `FlintApi` in `src/contract/api.ts` before `.middleware`); implement it as an `Effect.fn` service function taking the `Actor` and handle it with `withActor` in the domain module under `src/server/` (`GroupLayer<"name">` annotation on the group layer, registered in `src/server/http/handler.ts`); add its outsider scenario to `contractCalls` in `src/server/access.test.ts` (`tsc` enforces it); call it from the browser with `flint((client) => client.<group>.<endpoint>(...))` from `src/lib/api.ts` and from the CLI with `flint(config, ...)` from `cli/client.ts`; update `cli/guide.md`.
- Anything outside the caller's workspaces answers 404, never 403, so its existence does not leak: look objects up with the helpers in `src/server/access.ts`. A user-facing check carries a human `message` (a failure answers 400 `invalid_request` with the first message); a missing key uses `annotateKey({ messageMissingKey })`.
- Payload fields are `Schema.optionalKey`, never `Schema.optional`, which encodes `undefined` as `null` in JSON; call sites wrap objects that may hold `undefined` in `present()`. Normalizing text schemas (trim, case) run their checks on the decoded value, so use `normalizedText` or checks that tolerate what decoding normalizes. Responses decode strictly: stubs and CLI fixtures return every field of the schema.
- `/api/v1/**` is a Nitro route (`src/server/routes/api-v1.ts`, set in `vite.config.ts`) that hands the request to `handleApi`; a TanStack splat route costs about 18% CPU. `src/server/routes/api-error.ts` answers a malformed path under it with the JSON `not_found` envelope (h3 rejects it with its own 400 before any handler), and `handleApi` answers HEAD as GET without a body. `/files/*`, `/api/auth/*`, `/api/webhooks/gitea` and `/api/health` stay TanStack route files; `plainRoute` runs on the request's abort signal, so a read stops when the client leaves.
- Server code lives under `src/server/**`: the client build fails when client code imports it (value imports; types are fine), and `scripts/check-client-bundle.ts` fails the build when server markers reach `.output/public`. `bun`'s `SQL` and `S3Client` are imported only in `src/server/db` and `src/server/storage`; everything else uses the `Db` and `Storage` services.
- Configuration is the `Config` service in `src/server/config.ts`, parsed once from `process.env`. Variables Flint owns start with `FLINT_`; third-party ones keep their vendor's prefix (`GITEA_`, `S3_`, `OPENROUTER_`, `TYPESAFE_`), plus `DATABASE_URL` and `PORT`. A new variable goes into `EnvSchema` and `toConfig`, `.env.example` and the table in `docs/self-hosting.md`; an old name that is still set fails startup through `renamedVariables`.
- Migrations are new `migrations/NNNN_name.sql` files; never edit an applied one.

## Database and side effects

- Run every query on the current executor: `const db = yield* Db` inside the effect, helpers included. Inside `Db.transaction` that `Db` is bound to the transaction and dies when used after it ends, so never start background work from it. A nested `transaction` is a savepoint, and the queries of one transaction run one at a time.
- Side effects of a write run through `Db.afterCommit` and never before the commit: publishing a realtime event (`Realtime.publish`), closing streams (logout, token revoke, member removal, workspace deletion), refreshing an embedding and `ObjectDeletions.wake`. Hooks run uninterruptibly, in order, and a failing hook is logged and skipped.
- Unsafe methods (POST, PUT, PATCH, DELETE) run uninterruptibly once their handler starts, so a client that disconnects never leaves a half-applied write; upload bodies stay interruptible until the S3 put and the row insert begin. The authentication middleware wraps them.
- Delete S3 objects only through the outbox: deleting an `attachments` row, by any path, fires a trigger that queues its key in `object_deletions`, and `ObjectDeletions.drain` deletes the object only when the attachment lookup finds no row for the key. A drain claims up to 25 queued rows per transaction with `FOR UPDATE SKIP LOCKED` and keeps the transaction open across that batch's S3 calls, so two drains, in one process or two, never handle the same key (a lease column would avoid holding a connection but needs expiry logic; the pool's 10 s idle-in-transaction limit ends a hung batch, and its rows stay queued). A storage key is `<workspaceId>/<fresh uuid>` per physical upload, `attachments.storage_key` is unique, and a trigger rejects an insert under a queued key (migration 0011), so a restore or copy path must write a new key. The storage sweep queues orphans only after a successful listing, and its retry drain runs either way.
- Bun SQL encodes `${value}::jsonb` itself, so pass the raw value; pass arrays as `sql.array(ids, "uuid")`; `db<Row>` takes the row type, not an array type; map `timestamptz` rows with `jsonDates` before they leave as JSON; detect unique violations with `onUniqueViolation`.
- Jobs (trash purge, storage sweep) start only from the Nitro boot plugin `src/server/plugins/runtime.ts` through `startServerRuntime({ jobs: true })`; tests and scripts get a runtime without them.
- Key issue-derived queries under `["issues", projectId]`. `src/lib/realtime-cache.ts` patches cached rows from the summary in issue update and wiki write events and refetches only queries whose members can change, so a new list kind needs a rule there.
- Realtime transports deliver `open` through `useRealtime`; keep draft retry and catch-up there, so SharedWorker joins and the direct fallback behave alike. The first `open` refreshes only queries loaded well before the connect, later ones refresh everything, and focus refetches only while the stream is down. Shared tabs stay subscribed while hidden and apply queued events when shown.

## Tests

- Call `resetDatabase()` from `test/helpers.ts` in `beforeEach` and stub Gitea by spying on `fetch` (`stubGiteaUsers`). Reach the API through the real handler: `fetchApi(request)` and `sendApi(auth, method, path, { body })` from `test/helpers.ts`; `callRoute(Route, request)` only for the TanStack route files. `auth` is a session cookie from `sessionCookieFor` or `Bearer <token>`.
- Call domain functions from tests with the Promise wrappers in `test/promises.ts` or `runTest(effect)` from `test/runtime.ts`; `hub` there is the `Realtime` service. Tune settings with the `config` object from `test/config.ts` and call `restoreConfig()` in `afterEach`. After a deletion, `drainDeletions()` from `test/s3.ts` runs the outbox before you check the bucket.
- The client validates payloads before sending them, so fixtures use real UUIDs and complete objects. For a second `ObjectDeletions` (another process), build one over the test `Db` and `Storage` as `src/server/storage/deletions.test.ts` does; use `lockTable` from `test/runtime.ts` to hold a request on a lock, and `TestClock` through `Layer.provideMerge` to run a periodic fiber without waiting.

## Effect v4

Effect is v4 (`effect@4.x`), and memory of v3 is wrong in many names. Read the `.d.ts` in `node_modules/effect/dist/` before using an API. Services are `Context.Service<Self, Shape>()("Key")`; errors are `Schema.TaggedError<Self>()(tag, fields)` or `Data.TaggedError`; `Semaphore` is its own module; use `Effect.forkScoped`, `forkDetach` and `forkChild`; `Fiber.await(fiber)` is a function; `Stream.scan` takes a lazy initial value; subpaths are `effect/http` and `effect/http-api` without `unstable/`. `Effect.gen` and `Effect.fn` take anonymous generators. Pass `Effect.die` directly as a `catch` handler instead of writing a callback. Native work that outlives its fiber (Bun image encoding) runs in `Effect.uninterruptible(Effect.promise(...))` so a queue permit is held until it settles. Use Effect where it replaces a mechanism (lifecycle, cancellation, typed errors, services, the contract), not around pure helpers.

## Code

- `cli/` imports only `node:*`, `effect`, `src/contract` and pure helpers from `src/lib`, never `src/server`. Keep `cli/guide.md`, which `flint skill` prints, in step with the commands.
- `src/lib/markdown.ts` wraps Tiptap's ordered-list tokenizer for letter and Roman markers, start values and mixed `.`/`)` delimiters (normalized to `.`). Keep it re-lexing block-first content and continuation blocks at the full marker-prefix width, keeping initial paragraph text, reusing tokenized nested lists (re-parsing them is exponential) and merging bare markers into the previous item.
- Android's system Back closes the top open layer through `useCloseOnBack` (`src/lib/close-watcher.ts`, a `CloseWatcher`, Android only like Base UI's Drawer). The layer roots in `src/components/ui/` own an `actionsRef` and their popups call the hook; a popup built on Base UI primitives outside those wrappers, such as the lightbox, calls `useCloseOnBack(open, close)` itself.
- `src/components/media-viewer.tsx` mounts PhotoSwipe inside a Base UI dialog, so it nests above other dialogs and their focus traps. Base UI popups stop arrow-key propagation, so the viewer forwards keys itself; unmount with `dispose`, as `pswp.destroy()` only closes an opening viewer.
- `src/routeTree.gen.ts` is generated: after adding or deleting a route file, `bun run build` regenerates it, and `tsc` fails until then.

## Style

- No code comments except lint suppressions with reasons (`oxlint-disable-next-line <rule> -- <reason>`) and directives that change behavior. Fix a diagnostic before suppressing it; a config override is the last resort. Write components and helpers as arrow functions above their first use.
- Lint rejects parameters typed `unknown` or `object` (parse at the boundary and accept a named type), a conditional spread of an empty object, a statement after another without a blank line before `return` or `yield*`, and a `const Foo` helper function in PascalCase; name schemas `FooSchema` and their type `Foo`.
- UI is shadcn `base-nova` on Base UI: compose with `render`, add with `bunx --bun shadcn@latest add`, and keep edits to `src/components/ui/` small. Lint rejects arbitrary values, so use the tokens and sizes in `src/styles.css` or add a token or `Button` size.
- Change issues only through `useUpdateIssue()` or `writeIssue` from `src/lib/use-update-issue.ts`, whose per-issue queue keeps optimistic edits and conflicts consistent.
- In render, read module state or the query cache through a hook such as `useSyncExternalStore`, because the React Compiler memoizes plain reads.
- Anything the workspace layout mounts imports `LazyMarkdownEditor`, not `MarkdownEditor`, to keep Tiptap out of the main chunk.
- Register shortcuts with `useCommands` or `useHotkey` from `src/lib/use-hotkey.ts` and list new keys in `src/components/shortcuts-dialog.tsx`.
- Every page has zero axe violations (`agent-browser a11y`) in both themes and fits a 393 px phone without horizontal scrolling.
- agent-browser's headless Chrome reports `hover: none`, so `hover:` styles never show there. Reload after editing a route loader, because HMR keeps the old one.

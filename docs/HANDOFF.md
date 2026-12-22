# Handoff — where the project stands

_Last updated: 2026-12-06 (Phase 3: agent tokens and `POST /agent/events` in `apps/api`, the Claude Code hook in `packages/agent-hook`, the agents page in `apps/web`, then the Codex CLI, Gemini CLI and Cursor hooks and the Aider launcher)._

## Done (Phase 0)

- Protocol v1.0.0, reducer with 8 tests, GitHub webhook mapper (push, pull_request, review, issues, comments, workflow_run, check_suite).
- Pixi engine: desks, team/meeting/focus rooms with seat assignment, procedural human + robot avatars,
  status icons/animations (coding, reviewing, discussing, building, blocked, celebrating, in_room, focus, offline),
  agent tool-trail bubble, CI lamp, wall board, confetti on merge, hover tooltip, click → link.
- Demo with simulator + manual event buttons. Verified in headless Chromium (screenshot in `docs/assets/office.png`).
- Lite action: `collect.ts` (REST → events → replay with decay), bundled with esbuild, `action.yml`, Pages workflow dogfooding this repo.
- Docs + templates for an open-source community.
- Published: repo lives at <https://github.com/repofloor/repofloor>, Pages is on (Source: GitHub Actions) and the
  dogfooded office is live at <https://repofloor.github.io/repofloor/>. The `CI` and `Repofloor office` workflows are green.
- The 16 starter issues from `docs/GOOD_FIRST_ISSUES.md` are open as issues #1-#16, labelled `good first issue`
  plus an area label (`engine`, `reducer`, `lite`, `demo`).

## Done (Phase 2 kick-off)

- `docs/adr/0001-full-mode-stack.md`: **self-hosted TypeScript services on plain Postgres**, Supabase not adopted
  as the platform. Redis deferred (in-process fan-out, then Postgres `LISTEN`/`NOTIFY`); the database stays
  replaceable; authorization is a cached GitHub call, never a permissions table.
- `apps/api` skeleton, no runtime dependencies beyond the two workspace packages: HMAC-SHA256 signature
  verification over the raw body (`WEBHOOK_SECRET`), `githubToEvents` + `reduce` into an office snapshot,
  dedup on delivery-derived event ids, `POST /webhook`, `GET /office/:owner/:repo` (with decay on read),
  `GET /healthz`. `apps/api/README.md` has the GitHub App setup and local tunnel instructions.
- **Postgres behind `OfficeStore`** (next step 2a, done): `PostgresOfficeStore` on plain SQL — `offices`
  (snapshot as `jsonb`) and `applied_events` (primary key on the event id, so dedup survives a restart),
  numbered `.sql` migrations applied at startup by a small runner, an hourly retention cut on old event ids.
  `pg` is the only new dependency and is imported lazily; without `DATABASE_URL` the in-memory store is used
  and `pg` is never loaded. The `OfficeStore` interface is unchanged.
- **Authorized reads** (next step 2b, done): `GET /office/:owner/:repo` asks GitHub
  `GET /repos/{owner}/{repo}` with the caller's own `Authorization: Bearer <token>`, caches the answer per
  (caller, repo) for 60s and drops it on `installation_repositories` / `member` deliveries. No permissions
  table — GitHub stays the only ACL. Public offices need no token; unknown visibility is treated as private.
  A refused caller gets the same `404` as a non-existent office.
- **Sign-in and App installation** (next step 2c, done): "Sign in with GitHub" through the App's OAuth leg —
  `/auth/github` → `/auth/github/callback` → a server-side session behind a signed, `HttpOnly` cookie that
  holds an opaque id and nothing else, so the browser never sees the GitHub token. `GET /office/...` accepts
  that session *or* the bearer token it accepted before, and both still end in the same `RepoAccess.canRead`:
  a session is an identity, not a permission, and there is still no permissions table (rule 6 intact).
  `/auth/me`, `POST /auth/logout` (destroys the record server-side), `/auth/install`, and the App's Setup URL
  `/auth/install/callback`, which reads the installation back from GitHub as the App rather than trusting the
  unsigned `installation_id`. Installations are persisted by migration `002_installations.sql` and by the
  signed `installation` delivery; installation tokens are minted from the private key (RS256 JWT via
  `node:crypto`) and cached **in memory**, so the database holds no credential at all. Still no new runtime
  dependency — `pg` remains the only one.
- `docker-compose.yml` + Dockerfiles: `WEBHOOK_SECRET=dev-secret docker compose up --build` brings up
  Postgres + api + realtime. **Run for real on 2026-10-15** (2D-1) — see below.
- 91 tests in `apps/api` (one skipped: the Postgres integration test runs only with `DATABASE_URL` set).
  No live GitHub and no live database in CI: GitHub is faked, and the App JWT is verified against a keypair
  generated inside the test.

## Done (Phase 2A — `apps/api` hardening)

- **A1**: the read decision moved out of `handleOffice` into `src/authorize.ts`
  (`authorizeOfficeRead`, exposed as `app.authorizeRead`). It takes an `IncomingMessage`, which a
  WebSocket upgrade request also is, so 2B's socket runs this check rather than its own.
- **A2**: ingest is atomic. `OfficeStore.transaction(key, fn)` — optional, so a store without one
  runs inline — wraps mark-delivered + save, and publishing moved after the commit. The Postgres
  implementation takes a transaction-scoped `pg_advisory_xact_lock` on the office id, which extends
  the in-process `KeyedQueue` guarantee across processes and covers an office's first delivery too.
- **A3**: `GET /offices` (public to anyone, private only to a caller GitHub vouches for, `partial`
  when a check was unavailable); structured JSON logs in `src/log.ts` with `LOG_LEVEL`, wired through
  `createApp` and `server.ts` — query strings are never logged, because the OAuth callback carries a
  live code in one; and [`docs/OPERATIONS.md`](OPERATIONS.md) with the single-command `pg_restore`
  ADR 0001 promised, plus what every log line means.
- 122 tests in `apps/api` (one skipped: the Postgres integration test needs `DATABASE_URL`).

## Done (Phase 2B — `apps/realtime`)

- [ADR 0002](adr/0002-realtime-transport.md): **WebSocket via `ws`** (Node has no WebSocket *server*; writing
  RFC 6455 ourselves would mean maintaining frame parsing on an unauthenticated edge), **fan-out over Postgres
  `LISTEN`/`NOTIFY`** rather than Redis, and **ephemeral presence** that needs no protocol change.
- **B1**: `PostgresEventPublisher` / `PostgresEventSubscriber` in `apps/api`. A `NOTIFY` payload is capped at
  8000 bytes, so a notification carries its events when they fit and a bare office id when they do not; the
  subscriber then loads the snapshot. One dedicated `LISTEN` connection outside the pool, reconnecting with
  backoff, and reporting a resync afterwards because it cannot know what it missed.
- **B2**: `apps/realtime` — `ws` behind `src/socket.ts`, one channel per office, created on the first join and
  dropped on the last leave. **Every socket is authorized by asking `apps/api`'s own `GET /office/...` with the
  caller's credentials forwarded**, so the check that runs is A1's rather than a copy: a WebSocket cannot carry
  an `Authorization` header, so a browser's only identity is the session cookie, and sessions stay in the api's
  memory so no credential is ever written to the database. realtime holds no credential of its own. A refused
  client never becomes a socket — the upgrade gets 401/404/503 and the connection is destroyed.
- **B3**: presence with TTL. Arrival is `actor.upsert`, departure `actor.leave`, a watcher lands on `idle` —
  no protocol change, `PROTOCOL_VERSION` unmoved. Two tabs are one person; a departure is announced only for a
  viewer the persisted snapshot does not already know, so closing a tab never marks a contributor offline.
  Liveness comes from the socket's own ping/pong, not from user activity.
- `docker-compose.yml` grows a `realtime` service; `apps/realtime/Dockerfile` mirrors the api's.
- 41 tests in `apps/realtime` (hub and presence with no network; the socket tests run real `ws` against a real
  `node:http` server), 132 in `apps/api`. Second runtime dependency: `ws`, after `pg`.
- One bug the tests caught: `/office/a%2Fb/c` decoded into the three-segment id `a/b/c`, which would have
  authorized one office and joined a channel named another. Segments are now validated after decoding.

## Done (Phase 2C — `apps/web`)

- The hosted UI, **Vite + TypeScript, no framework**: four pages (`/`, `/:owner`, `/:owner/:repo`,
  `/installed`), history routing, and a `<main>` the router swaps. ARCHITECTURE calls this app thin and
  it is: the pages are DOM, the behaviour is in the packages.
- **C1** The office page mounts `@repofloor/engine` against `GET /office/:owner/:repo`, in the shape
  `apps/demo` already used — `setState` for state, `applyEffect` for events, local `decay` between
  arrivals. Rule 1 holds: nothing but `OfficeState` and `OfficeEvent` reaches the renderer, which is
  why the same renderer still draws the Lite page from a static file.
- **C2** Sign-in behind a button (`/auth/github?return_to=…`), `/auth/me` at boot deciding the header
  and the empty states, `POST /auth/logout`, and `/installed` — a real page for what
  `/auth/install/callback` answers as JSON. Point the App's Setup URL at
  `/auth/install/callback?return_to=/installed`.
- **C3** Buildings → offices → office, all three from one `GET /offices`. `partial: true` renders as a
  notice saying the list is short and why, rather than looking complete.
- **C4** The 2B socket: `hello` is what turns the indicator live (not the open event), `snapshot`
  replaces state wholesale, `events` animate and are reduced locally with the same pure `reduce` the
  server ran — otherwise the strip and the log would drift from the canvas. Reconnect is exponential
  with ±25% jitter (every page watching an office loses its socket in the same instant); `4001`/`4004`/
  `4003` end the loop, because retrying a refusal only makes the api authorize us again.
- **Two items of `docs/VISUAL_TARGET.md` fell out**, both DOM rather than engine work: the per-actor
  status strip (`name · emoji · what they are doing`, busiest first) and the running activity log. Together
  they are most of issue #15 — the office in words, in the DOM rather than inside a WebGL context.
  `src/describe.ts` is pure and has no DOM import, so `apps/demo` can lift it as it is.
- **No second ACL anywhere in it** (rule 6): a `401` offers sign-in, a `404` says "does not exist, or is
  not yours" without claiming which, and `GET /offices` is taken at its word. The page holds no
  credential; the token stays in the api's memory.
- **One origin.** The api, the socket and these files are behind one reverse proxy, which routes
  `/office/...` by the `Upgrade` header. Not a preference: the session cookie is `HttpOnly`,
  `SameSite=Lax`, so a cross-site `fetch` would not carry it and the page would be permanently signed
  out. `apps/web/README.md` has the proxy table.
- `scripts/fake-services.mjs` (`pnpm --filter @repofloor/web dev:fake`) answers the four routes and
  speaks the wire format with a seeded office and a trickle of events, so the page can be worked on
  without Postgres, a GitHub App or a tunnel. A fixture, not a second implementation — the snapshot is
  built by the real reducer out of real events. It authorizes nothing.
- 45 tests in `apps/web`, all DOM-free: routing, url building, frame parsing (including a snapshot from
  a future protocol major, which is refused rather than rendered), the strip and log wording over every
  event variant, the api's failure mapping, and the socket's state machine against a fake socket.
- Verified in the browser against the fixture at 360px and at 1024px: the floor renders, events arrive
  live, the strip reorders, the log fills, and the 404 page is the error state rather than an empty canvas.
  One real bug came out of looking: a flex-grown canvas box feeds back into Pixi's `resizeTo` and the
  floor grew to 6500px. The canvas height is `vh`-based and definite at every width now.
## Done (Phase 2D-1 — the stack, actually running)

- `docker compose up --build` brought up Postgres + api + realtime on 2026-10-15. Two things it revealed
  that no amount of reading would have:
  - **There was no `.dockerignore`.** Every Dockerfile installs from the lockfile and then copies sources,
    so that copy dropped the host’s `node_modules` on top of the one just installed. On Windows those are
    junctions into the host pnpm store, so the build died with `Cannot find module .../typescript/bin/tsc`.
    On Linux it would have *succeeded*, silently, with whatever the developer happened to have — the worse
    failure. Added, and it also cuts the build context down to almost nothing.
  - Publishing Postgres on 5432 collides with a local one. `POSTGRES_PORT` already existed for this;
    documented rather than changed, since nothing inside the stack uses the published port.
- **`pnpm smoke`** ([`scripts/smoke.mjs`](../scripts/smoke.mjs)): 12 checks against a running stack, all
  passing. The one that matters is *a webhook reaching a live WebSocket through `pg_notify`* — the first
  time that chain has run outside a test double. It also pins the authorization properties against the real
  thing: unsigned deliveries refused, a private office refused on both doors, and its name absent from
  `GET /offices`.
- **The documented restore was run** and does what `docs/OPERATIONS.md` claims: a single `pg_restore`
  brought back a deliberately deleted office. The api can stay up through it (the drop/recreate is one
  transaction, pooled connections survive), and `LISTEN` survives too — the channel belongs to the session,
  not the schema.

## Done (Phase 2D-1b — the stack serves a page)

- `apps/web` is in `docker-compose.yml`. One `web` service, built in two stages: Vite builds the bundle,
  and Caddy serves it **and** reverse-proxies `api` and `realtime` onto one origin. One service rather
  than a static server plus a separate proxy — a bundle and the routing in front of it change together,
  and ADR 0001's constraint is one maintainer.
- `WEBHOOK_SECRET=dev-secret docker compose up --build` now really is Full mode in one command:
  **<http://localhost:8080>**. Verified in a browser — the floor renders, and three webhooks delivered to
  the api moved it live with no reload (screenshot: `docs/assets/full-mode-proxied.jpg`).
- **The casing bug worth remembering.** Caddy matches header *values* case-sensitively; RFC 9110 makes
  them case-insensitive. The documented `@websocket` recipe (`header Connection *Upgrade*`) therefore
  matches a hand-typed `curl` and misses every real client, which send `connection: upgrade` lower case.
  The matcher is `*pgrade*`. When it is wrong the upgrade lands on `api`, which answers an ordinary
  `404`, and the page shows a floor that never moves — no error anywhere. `pnpm smoke` now has a check
  for exactly this, and it is why the smoke test earned its place twice.
- `pnpm smoke` was 17 checks at this point (18 since the agents page); the last four go through the proxied origin, including that an upgrade
  and a plain `GET` on the *same* path reach different services. They skip rather than fail when no
  proxy answers, so a services-only stack still passes.
- `WEB_PORT` joins `POSTGRES_PORT`, `API_PORT` and `REALTIME_PORT`: 8080 is taken on a developer
  machine about as often as 5432 is.

## Done (Phase 2D-3 — periodic resync)

- `collect()` moved out of `apps/lite-action` into **`packages/collect`**, shared by the Lite action and
  the api rather than copied. Rule 1 says Lite and Full must not fork, and a second copy of the collection
  logic would have been exactly that. Two Lite-specific constants became options: `mode` (a resync must not
  claim to be Lite — the engine reads it to know whether to expect live presence) and `userAgent`.
- `apps/api/src/resync.ts`: rebuild an office from the REST API as the App, on a timer. This is the only
  thing that uses the App identity for anything. It **replaces** the snapshot rather than merging into it,
  because merging would preserve the staleness it exists to remove.
- Why it exists: webhooks are a stream and streams have gaps — a delivery failing during a restart, GitHub
  giving up retrying, `pg_notify` dropping anything sent while nothing listens, or an office created before
  the App was installed. None of that is visible, because a snapshot quietly out of date looks exactly like
  a quiet repository.
- Behaviour worth knowing: one broken repository does not stop the sweep, and a failed repair leaves the old
  snapshot alone rather than destroying it; an owner with no installation is skipped, not failed; offices
  are swept one at a time, because GitHub's secondary rate limits are unkind to bursts; a sweep that
  outlasts its own interval is skipped rather than stacked; and nothing runs on startup, which is when the
  service can least spare the requests.
- `RESYNC_INTERVAL_MS` (default 6h, `0` disables) and `RESYNC_HOURS` (default 72). It starts only with both
  the App identity and Postgres, and the log says which one is missing when it does not.
- 142 tests in `apps/api`, ten of them for this.

## Done (Phase 3, first slice — agent tokens and `POST /agent/events`)

- [ADR 0004](adr/0004-agent-tokens.md). `apps/api` only; nothing in the protocol, the reducer or the
  engine changed, because all three have carried agents since Phase 0.
- `src/agent-tokens.ts` (mint, hash, in-memory and Postgres stores, migration `006_agent_tokens.sql`),
  `src/agent-access.ts` (the write check, asked of GitHub as the App) and `src/agent.ts` (the four
  `/agent/...` routes, validation, truncation, a per-token rate limit).
- `ingest.ts` gained `ingestAgentEvents`, which shares `commitEvents` with the webhook path: an agent
  event is reduced, saved, appended to the history and published exactly as a delivery is.
- The robot's provider and owner arrive as an `actor.upsert`, sent only when the snapshot does not
  already have them.
- **Not yet run against the real github.com.** The permission endpoint is documented as needing only
  Metadata (read), which the App has, but an installation token has never actually been used on it.
  Owed before anyone relies on this: mint a token on the running stack and send one event.

## Done (Phase 3, second slice — the Claude Code hook)

- `packages/agent-hook/claude-code.mjs`: one dependency-free file that is both the hook and its own
  installer (`install`, `uninstall`). Plain `.mjs` with JSDoc types and `checkJs`, so it can be fetched
  and run without a build and is still typechecked.
- **What leaves the machine is decided in one function, `targetFor`**: a path relative to the project,
  a command's name (never its arguments), a host. An unknown tool sends no target. The package README
  has the table.
- The token lives in `~/.config/repofloor/agent.json` (mode 0600), keyed by the repository's path, and
  never in the repository. The hooks go into `.claude/settings.local.json`.
- `apps/api/tests/agent-hook-contract.test.ts` runs the hook's output through `parseAgentEvent`. The
  two packages meet only over HTTP; this test is the only thing that keeps them agreeing.
- **Found by running it:** the installed copy did nothing at all on macOS. The script decided whether
  it was the entry point by comparing paths, Node resolves symlinks for the module it starts, and
  `/var` is a symlink — so under a temp directory the comparison failed and the hook exited quietly.
  Compared as real paths now, and the test runs the command from the settings file through the shell,
  which is what would have caught it.
- Run inside a real Claude Code session on 2026-12-06 (see "Found by running the agent flow").

## Done (Phase 3, third slice — the agents page)

- `apps/web` has `/settings/agents`: mint a token for one repository, copy the hook's install command,
  list and revoke. Linked from the header when signed in and from every office page, which preselects
  that office. `src/agents.ts` holds the wording and is tested; `views/agents.ts` is the DOM.
- The page mirrors nothing. It offers the offices `GET /offices` returns and lets the api's answer say
  whether the account may write; a 403/404/409/429 is explained in the form, a 501 replaces the form.
- The token is held in one variable until the page is left. Not in the URL, not in storage.
- **Found by writing it:** the proxy never routed `/agent/*`. Neither the Caddyfile nor the Vite dev
  proxy had the path, so a hook pointed at the public origin would have POSTed to the SPA fallback
  and the first slice's "mint with curl" only worked against the api's own port. Both route it now,
  and `pnpm smoke` has an 18th check that `/agent/events` through the proxy is answered by the api.
- `apps/api/tests/agent-web-contract.test.ts` runs the web's `ApiClient` against the real `createApp`
  (mint, list, revoke, the 501), the same way the hook's contract test does.
- Checked in a browser against the fixture: the link from an office, the preselection, a bad name, a
  refusal, a mint, a provider with no hook, the two-click revoke, 375px wide, signed out.
- **Not checked:** against a real stack with a real App (so the write check on github.com is still
  only the documented shape), and the signed-in 501 state in a browser. The smoke check has since run
  (see "Found by running the agent flow").

## Done (Phase 3, fourth slice — the Codex CLI hook)

- `packages/agent-hook/codex.mjs`, written against Codex CLI 0.174 (hooks are `stable` and on by
  default there). Codex's hooks copy Claude Code's shape: same events, same stdin fields, so the
  event-building half of the file is the same code.
- **The hooks are copies, not a shared module**, because each has to work as one fetched file.
  `tests/shared.test.ts` compares the copied functions' source and fails when one side changes alone.
- **Installed into the user's `~/.codex/hooks.json`, not the repository.** A project's
  `.codex/hooks.json` is shared with every clone, and ours holds a path into one person's home. The
  hook therefore runs in every project and is silent outside the configured ones (tested).
- Tokens for Codex live under `codex.projects` in `agent.json`, so a repository can hold a Claude Code
  robot and a Codex robot with a token each. `claude-code.mjs` was not touched and preserves the key.
- `targetFor` knows two tools: `Bash` (a string or argv; `["bash","-lc",script]` is unwrapped, and
  in plain argv an argument is never re-read as a command) and `apply_patch` (the first file in the
  patch's header). Everything else sends its name only.
- **Codex will not run the hook until the user approves it with `/hooks`.** The installer and the
  agents page both say so. Nothing we can do about that from a script, and nothing we should.
- **Not run inside a real Codex session.** The payloads in the tests follow Codex's generated JSON
  schema for the hook input, but `tool_input` is untyped there: that `apply_patch` puts the patch
  text in `tool_input.command` comes from the documentation, and whether `Bash` sends a string or
  argv was not observed (both are handled). One real session with `REPOFLOOR_DEBUG=1` settles it.

## Done (Phase 3, fifth slice — the Gemini CLI hook)

- `packages/agent-hook/gemini.mjs`, written from the documentation shipped with Gemini CLI 0.62 and
  checked against the source at 0.72. Hooks are on by default (`hooksConfig.enabled`).
- Gemini CLI calls the events `AfterTool` and `AfterAgent`. `fromGemini` renames them and the copied
  `eventFor` does the rest, so the event-building code is still one function in three files.
- **Installed into the user's `~/.gemini/settings.json`**, for the reason the Codex hook goes into
  `~/.codex`: the project file is shared. That file is the user's whole configuration, so `install`
  reads it before writing anything and refuses, touching nothing, when it is not plain JSON.
- **Three things Gemini CLI does differently, each handled:** it reads a hook's stdout as JSON (the
  hook prints `{}`), it runs hooks in a sanitized environment (the installed copy finds `agent.json`
  beside itself instead of trusting `XDG_CONFIG_HOME`), and timeouts are milliseconds.
- **It has no background mode**, so every tool call waits for the hook: normally a Node start-up and
  one local request, 1.2 s at worst. If that proves annoying the hook can hand the request to a
  detached child; not done, because nobody has felt it yet.
- Tool calls have no id in Gemini CLI's hook input, so every `seq` is invented and a retried hook is
  not deduplicated. Harmless: the reducer is idempotent about an agent "using a tool".
- **Not run inside a real Gemini CLI session.** The argument names in `targetFor` come from the
  tool definitions; older model families may use `path` where newer ones use `dir_path` (both read).
  Whether user-level hooks are really skipped in an untrusted folder was read from the code, not seen.

## Done (Phase 3, sixth slice — the Cursor hook)

- `packages/agent-hook/cursor.mjs`, written against Cursor's hooks documentation as fetched on
  2026-12-06. `cursor.com/docs` redirected to `docs.grok.com` that day, where the product is
  documented as "Grok Build"; the file paths (`~/.cursor/hooks.json`) and variables
  (`CURSOR_PROJECT_DIR`) were still Cursor's, and the hook uses those.
- `fromCursor` renames the events (`postToolUse`, `stop`, …) and takes `conversation_id` as the
  session; the copied `eventFor` does the rest. Installed into `~/.cursor/hooks.json`, token under
  `cursor.projects`, prints `{}`, finds `agent.json` beside itself: all as the Gemini hook does.
- **`claude-code.mjs` changed too.** Cursor runs the hooks it finds in `.claude/settings*.json`, so
  with both hooks installed one Cursor tool call would have moved both robots. The Claude Code hook
  now returns at once for an input carrying `cursor_version`. **Unverified assumption:** that Cursor
  hands a Claude-format hook its own input, base fields included. The documentation does not say.
  If it translates the input to Claude Code's shape instead, the guard never fires and the double
  robot is back; one real run shows which.
- **`targetFor` is a guess for every tool but `Shell`.** Cursor documents only that input. For
  `Read`/`Write`/`Delete` the hook reads `file_path`, `path` or `target_file` if present and
  otherwise sends no target. Log one real payload per tool and tighten this.
- Not covered, on purpose: cloud agents (they load repository hooks only), Tab, and the terminal
  product's separate hook system (`.grok/hooks/`, different event and field names).
- **Not run inside Cursor.** Only `cursor-agent` is installed on the machine this was written on,
  and whether that binary still loads `~/.cursor/hooks.json` is itself unconfirmed.

## Done (Phase 3, seventh slice — the Aider launcher)

- Aider has no hooks, so `packages/agent-hook/aider.mjs` is a launcher: `node aider.mjs run -- <args>`
  starts Aider and follows `.aider.chat.history.md` while it runs.
  [ADR 0005](adr/0005-aider-launcher.md) has the five options turned down.
- `callFor` reads three lines Aider writes about itself (`Applied edit to`, `Running`, `Commit`) and
  turns them into the common hook shape, so `eventFor` and `commandSummary` are still the copied ones.
- **It reads a file with the conversation in it.** Nothing but those lines is parsed or sent; a test
  runs a session with a secret in the prompt, reply, diff, command arguments and commit message and
  greps every request. An edit counts only for an existing file inside the project, because a reply
  can imitate Aider's lines.
- The launcher ignores SIGINT (Ctrl-C means "stop this reply" to Aider), forwards SIGTERM/SIGHUP,
  exits with Aider's code, and runs Aider unreported when unconfigured or when the server is away.
- `install` touches nothing of Aider's. The cost is that the user must start Aider through the
  launcher; the installer and the agents page say so.
- **Not run with Aider.** It is not installed on the machine this was written on. The line formats
  were read from Aider 0.86.2's source (`io.tool_output` writes `> text␣␣\n`), and every process
  test uses a stand-in script. Unseen in particular: Ctrl-C with the real program on a real terminal,
  and Windows, where signals and the `aider` launcher script (`aider.exe`/`.cmd`) differ.

## Prototype (2026-12-12 — a 3D office)

Not a phase of the roadmap: asked for directly, and built beside what is shipped. [ADR 0006](adr/0006-3d-renderer.md).

- **`packages/engine3d`**: `Office3DRenderer`, the same shape as `OfficeRenderer`, on three.js. Floor,
  glass-walled rooms, desks with a lit screen per working actor, chairs, room furniture, the wall board
  and the CI lamp, all boxes in two instanced meshes. Orbit camera, labels that keep their size on
  screen, tooltips, click-through, confetti on a merge, the lamp flashing on a CI failure.
- **Characters behind a contract** (`CharacterKit`): `proceduralKit` (jointed boxes; robots look like
  robots) and `riggedKit` (a rigged model and its clips). Eight poses, chosen from the status by one
  pure function. [`docs/CHARACTERS.md`](CHARACTERS.md) says what a model has to bring.
- **`apps/demo3d`**: the prototype on the demo's simulator, `pnpm --filter @repofloor/demo3d dev`.
- **Shared with the flat renderer, by moving rather than copying:** who sits where is now
  `packages/engine/src/seating.ts`, pure and tested, and the flat renderer calls it. **This is the one
  change to shipped code** (it is in the Lite bundle, so `dist` was rebuilt). Checked by running the
  three methods as they were on `main` beside the new function over 400 random offices at five clock
  values: 41,940 seats, all identical. That comparison was a throwaway script, not a test in the repo. The engine exports
  its pure modules by subpath so the 3D bundle carries no Pixi (checked: none in `apps/demo3d/dist`).
- Measured: the 3D demo is 694 kB, 178 kB gzipped, in one chunk; the flat demo's chunks total about
  177 kB gzipped.
- **Found by running it:** characters were made and thrown away at once. A kit that answers
  synchronously was asked before its actor was registered, and the "did the actor leave while the model
  loaded?" check took that for a departure. The actor is registered first now.
- **Tried in a browser:** people walking in through the door and to their desks, into a room through
  its door, seated and typing; robots; the label pills; the tooltip (an agent's trail); dragging to turn
  the camera; wheel zoom; reset camera; the lamp going red on a CI failure; the pill saying why a
  `?character=` file was refused.
- **Published (2026-12-12), this repository only:** <https://repofloor.github.io/repofloor/3d/>. The page
  shows a published `office-state.json` when there is one beside it or one folder up, and the simulated
  team otherwise or with `?sim`; in the published mode the simulator's panel is gone and the snapshot is
  polled like the flat page does. `apps/demo3d/dist` is committed and checked by CI, and this repo's
  `office.yml` copies it into the Pages artifact — that workflow has `pages: write` and builds nothing,
  and every run replaces the whole site, so the copy has to be in every run. The flat page does not link
  to it (that page is the Lite bundle, which every repository gets); the README does. No history player
  in 3D.
- **The front page since 2026-12-13, this repository only** ([ADR 0007](adr/0007-3d-front-page.md)): the
  site's root is the 3D office, the flat one is at `/2d/`, and `/3d/` is kept for old links. `office.yml`
  moves the action's `index.html` and `assets/` into `2d/` and copies `apps/demo3d/dist` over the root;
  the two JSON files stay at the root and both pages look one folder up for them. The 3D page now has
  the flat page's panel: history player and event log, from `apps/demo/src/published.ts`, which both
  pages import. Under 800 px the panel goes below the office. Checked on a locally assembled copy of the
  site, with a generated history and with the site's real files (root, `/2d/`, `/3d/`, `?sim`, a 375 px
  viewport, a full replay, scrubbing back, the lamp on a CI failure), and the flat page alone as the
  Lite action ships it: not checked on Pages before the merge, because Pages only deploys from `main`.
  Confetti on a merge was not seen in 3D then: a piece was 0.09 tiles, a pixel at whole-floor zoom, and
  gone in a second. Since 2026-12-13 a piece keeps its size on screen as a name label does
  (`confettiSize`), there are 90 of them, they flutter down and lie on the floor for about three seconds
  before fading (`packages/engine3d/src/fx.ts`, tested); seen at whole-floor zoom in the simulator
  (`docs/assets/office3d-confetti.jpg`), not in a replay. `docs/assets/office3d.jpg` is this
  repository's front page, `office3d-closeup.jpg` the simulated team; both 1100x640 scaled to 800x465.
- **Found through the 3D page's console (2026-12-12), and it was a bug in both offices:** `paletteFor`
  shifted an unsigned hash with `>>`, which reads the top bit as a sign, so about half of all ids indexed
  the colour tables below zero and got no shirt, hair or accent colour. three.js said so in a warning;
  Pixi had drawn those parts without complaint. Now `>>>`, with a test. People whose hash has the top
  bit clear look as before; the other half get the colours they were always meant to have. The
  screenshots in `docs/assets/office3d*.jpg` were retaken afterwards.
- **Findable pages (2026-12-22):** both pages now carry a description, Open Graph tags, an icon, a
  `<noscript>` sentence and a "made with Repofloor" link in the header. The flat page is what Lite puts on
  other people's Pages, so it names no site of ours (no canonical, no image); the 3D page carries the
  share image. A `robots.txt` under `/repofloor/` would do nothing: crawlers read it at the host root only.
- **Zoom buttons in 3D (2026-12-13):** the flat office's − / + / ⤢ cluster, bottom right, for anyone
  without a wheel (`Office3DRenderer.zoomBy`, `buttons: false` to leave them out). Same 1.25 / 0.8 steps,
  inside the wheel's limits (`packages/engine3d/src/camera.ts`).
- **Replay speed means what it says (2026-12-13), in both pages.** The player jumped over quiet stretches
  the moment nothing was happening, so a replay lasted as long as its event count and no longer: this
  repository's 41 events were over in about four seconds at every speed. Now each event gets its share
  of the chosen time before the cursor moves on (`paceFor` and `advance` in `packages/replay`, tested on
  a virtual clock), capped at 8 s an event. Measured in a browser on the site's real files: "10s" took
  9.2 s and "30s" 26.6 s in 3D, "10s" 9.4 s in the flat page. A "10m" speed was added and the chosen
  speed is outlined. `apps/web`'s own player (`apps/web/src/replay.ts`) followed the same day: it calls
  the same two functions, has the 10m speed and marks the chosen one. A history too long to give every
  event a tick (a repository's whole life in Full mode) is paced by the clock alone, or it would last as
  long as its event count from the other side. Measured against the fake services, which now answer
  `/office/:owner/:repo/events` with a week of bursts: "10s" took 8.9 s, "30s" 22.5 s (events at the
  same instant go past together). Not seen against the real api.
- **Offline people are drawn dimmed (2026-12-13), as in the flat office.** They used to be hidden, which
  left the floor empty for most of a replay of this repository's history. `Character.setFaded` is part of
  the contract: a character fades the materials it owns (35% opacity, the flat office's figure; the name
  label fades to 55% so it stays readable), and `riggedKit` now copies every material per character, not
  only the tinted ones, so one fading does not fade the rest. Seen on the site's real files, at "now"
  and scrubbed back; no rigged model has been faded in a browser, only in the tests.
- **Not done, not verified:**
  - **No real exported character has been loaded.** `riggedKit` is tested with a two-bone skinned box
    built in code; the `?character=` path of the demo has only been opened with a file that does not
    exist.
  - Seen in the app's browser pane only, which was hidden and so animated slowly: the poses were looked
    at in screenshots, not watched moving. **Not seen at all:** confetti on a merge, the lamp's flash,
    clicking through to an actor's link, panning. Not tried on a phone or with touch.
  - The renderer class itself (camera, pointer, labels) has no test; what is tested is everything that
    runs without a browser.
  - Not offered in `apps/web` or in the Lite action. No rooms' name plates, no emoji, no agent tool bubbles yet —
    the flat renderer has those.
  - Walking avoids walls but not furniture.

## Found by running the agent flow (2026-12-06)

What was run, and what was not. The compose stack was built and started locally **without** a GitHub
App (no credentials were at hand), so it is the stack `docker compose up` gives a newcomer:
`"signIn":"disabled","appIdentity":"absent","agents":"disabled"`.

- **`pnpm smoke` passed 18/18**, on non-default host ports (`API_PORT`, `POSTGRES_PORT`; `API=` /
  `WS=` / `PROXY=` for the script). The first run of the 18th check, the one for `/agent/events`.
  Nothing needed fixing.
- **Claude Code 2.1.337, headless (`claude -p`), fired the installed hook.** Five tool calls (Read,
  Edit, Write, Bash, Grep) became five `tool_call` bodies with relative paths and `git status` for the
  command; SessionStart, Stop and SessionEnd became `start`, `end`, `end`. The hook was pointed at a
  local forwarder that recorded each body and passed it on to the proxy, so the path was hook →
  recorder → Caddy → api: all eight POSTs were answered `501 agent_tokens_not_configured`, the hook
  stayed silent and Claude Code was unaffected. The token was a placeholder; a 501 never looks at it. The real input carries much more than the documented fields
  (`tool_response`, `last_assistant_message`, `transcript_path`, `effort`, …); a redacted copy is now a
  test in `packages/agent-hook/tests/claude-code.test.ts`, which asserts none of it reaches the body.
- **Found: a server without sign-in offered sign-in everywhere.** `/auth/me` answers 501 there and the
  page treated that like "nobody signed in", so the header, the agents page and every empty or
  not-found state showed "Sign in with GitHub" — a link to `/auth/github`, which answers
  `{"error":"sign_in_not_configured"}` as raw JSON. `ApiClient.session()` now tells the two apart,
  `ViewContext.signIn` carries it, and no sign-in link is drawn when it is false; the page says the
  server has no sign-in configured instead. `SIGN_IN=off` on the fixture reproduces it.
- The root README still said 17 smoke checks. It is 18.
- **Open question, not changed here:** a search of the whole project sends the checkout folder's own
  name as its target (Claude Code passes the project directory as `path`; the run sent `"proj"`). It
  is "the directory searched", as the README table says, but it is a name from the person's disk
  rather than from the repository, and the two can differ. `projectPath` is copied into every
  adapter, so changing it (to `.`, or to nothing) is its own change.

**Still not verified, and why:**

- **Mint in the page → install → see the robot.** Needs the App's private key and OAuth secret in a
  local `.env`; they were not available. Nothing past the 501 has been exercised by a real agent: not
  the token, not the write check against GitHub, not the robot in the office. An **untested** route
  that should avoid a tunnel for this part, read off the code: add
  `http://localhost:8080/auth/github/callback` to the App's callback URLs, set
  `PUBLIC_BASE_URL=http://localhost:8080`, and record the existing installation through
  `/auth/install/callback?installation_id=…` (it is read back from GitHub as the App). The office
  itself then has to come from a resync sweep or a hand-signed delivery, since no webhook reaches
  localhost; until one does, the mint form has no repository to offer.
- **Codex CLI, Gemini CLI, Cursor and Aider were not run.** Only Claude Code was. Their hook inputs are
  still written to documentation, and Cursor's to guesses.

## Found by running it (2D-3 follow-up)

- **The Dockerfiles did not know about `packages/collect`.** CI ran `pnpm build` over the workspace and
  passed; the images carry their own list of what to copy and build, and nobody updated it. Image builds
  were not covered by CI, so the only way this surfaced was building one — **now closed**: the `images`
  job builds everything `docker-compose.yml` defines, on every PR. Fixed in both `apps/api` and
  `apps/realtime`, and `RESYNC_INTERVAL_MS` / `RESYNC_HOURS` added to the compose file, which also did not
  pass them through.
- **A repository that 404s used to blank the office.** `collect`'s `get` turns a 404 into an empty list,
  which is right for a sub-resource — no commits yet, a 409 on an empty repo — and wrong for the repository
  itself: resync replaces what it has with what it collects, so a renamed, deleted or no-longer-visible
  repository produced a valid, empty snapshot and overwrote a real office with it. The first real sweep
  reported `office resynced, actors: 0` for a repository that has never existed. The repository fetch is
  strict now, so it fails, the sweep carries on, and the old snapshot is left alone.
- Verified against real GitHub: a sweep minted an installation token from the App's private key and rebuilt
  `repofloor/repofloor` with its actual contributors and 15 issues.

## Noted, not scheduled

- **Visual target** ([`docs/VISUAL_TARGET.md`](VISUAL_TARGET.md), 2026-10-15): a pixel-art reference from the
  maintainer. Rooms as real architecture rather than tinted regions, furniture that differs by room kind, a
  per-actor status strip and a running activity log under the canvas. Broken into a Phase 1.5 in the roadmap.
  Phase 2 stays ahead of it. The last two items landed in `apps/web` with 2C; the engine-side ones (walls,
  doorways, furniture by room kind, the palette pass) are untouched and are the larger half.

## Not yet done / known rough edges

- Engine: a long two-word display name ("Ali Osman") is wider than the three tiles between desks, so it
  crowds its neighbours even with the label stagger. Worth noting because it fooled us once: at a zoomed-out
  view that one label reads as two overlapping ones, and PR #31 describes it as an avatar-placement bug.
  It is not — there is no placement bug; it is one wide label.

- ~~Speech bubbles overlap when several actors in the top desk row talk at once.~~ Staggered across three
  lanes, keyed on the desk column, with a stem so a lifted balloon still points at its owner.
- Avatars walk in straight lines through desks (A* on the tile grid — issue #5).
- `applyEffect` is called by the demo; Lite page never calls it (no live events) — fine for now.
- No engine unit tests (visual package). A Playwright screenshot workflow is issue #16.
- ~~Lite `collect.ts` does not page beyond 100 commits / 50 PRs / 50 issues / 20 runs.~~ Paginated now, with
  `MAX_PAGES` as a guard rather than a view. Contributors stay capped at 30 and workflow runs at 20 on
  purpose: a floor cannot draw two hundred people, and only the latest CI status is read.
- ~~`apps/realtime`: the resync after a reconnect reloads every live office at once.~~ Capped at four at a
  time (`RESYNC_CONCURRENCY`). It runs exactly when the database has just come back, which is the worst
  possible moment for a burst.
- `apps/api`: sessions live in memory, so a restart signs everyone out and more than one instance needs
  sticky sessions. Deliberate — it keeps every credential out of the database — but it is the first thing to
  revisit when the service is run in more than one place.
- `apps/api`: the sign-in flow has never been run against the real github.com. Everything is covered against
  a faked GitHub; creating the App and walking the redirect once is still owed.
- `monitors` map redraw happens per `setState` for every actor — cheap, but could be diffed.
- `apps/web`: never run against the real `apps/api` or `apps/realtime` — only against its own fixture.
  It is written to the routes and the wire format as they are in this repo, but 2D-1 is where that is proven.
- `apps/web`: `src/wire.ts` is a hand-kept copy of the client half of `apps/realtime/src/wire.ts`, because a
  browser bundle must not depend on a server package. Every frame is validated, so drift degrades to "frame
  ignored" rather than a broken page — but it is drift that nothing checks.
- `apps/web`: no light theme, deliberately (the engine's floor is dark and opaque), and no localization yet
  (Phase 1 lists tr/en). The strip and the log are English strings in `src/describe.ts`.
- `apps/web`: the office page polls nothing. If the socket is refused, the snapshot is whatever the first
  `GET` returned and it ages in place — correct, but a Lite-style poll would be a cheap fallback.
- `apps/demo` still has no status strip and no activity log; `src/describe.ts` is pure and could be lifted.
- `apps/api`: a **parked** backfill (ten consecutive failures — a repository deleted, renamed or made
  private) is visible only as a `warn` line and a `parked_reason` column. Nothing unparks it, and nothing
  reports it: an office whose history quietly stops early looks exactly like one nobody asked for.
  A rename is the case worth fixing first, since the repository still exists under a new name.
- Phase 2.5 covers the hosted player and the Lite window. There is no *link* to a moment: a replay cannot
  be shared, because the cursor lives in memory rather than in the URL.

## Immediate next steps (suggested order)

The remaining Full-mode work is phased in [`docs/ROADMAP.md`](ROADMAP.md) as **2A → 2B → 2C → 2D**,
and each sub-phase there is lettered (A1, A2, …). This list says only where we are in it:

1. ~~**2A — `apps/api` hardening**~~, ~~**2B — `apps/realtime`**~~, ~~**2C — `apps/web`**~~ and
   ~~**Phase 2.5 — history and replay**~~ are all done. The chain has been run end to end against
   the real github.com: sign-in, webhooks, `pg_notify` → socket, resync minting installation
   tokens, and a backfill that reached two seconds after the repository was created.
2. **2D is finished except D2 and D4.** D2 is a maintainer step, not a coding one: push to a repo
   the App is installed on, so a real webhook arrives. D4 (sessions across restarts) waits until
   running in more than one place actually hurts — sessions are in memory on purpose, to keep
   every credential out of the database.
3. **The external `uses:` path is still unproven.** Nobody has yet added the published action to a
   repository that is not this one. Deliberate: the only candidate had a live Pages site of its own.
4. Phase 1 polish (bubble stagger, A* walking #5, night tint #4, text alternative #15) is
   deliberately *not* in this queue — those are the `good first issue` set, left for contributors.
   Take one only if it ages without a taker.
5. **Phase 3 — agents** is under way. The receiving end is done (tokens, `POST /agent/events`).
   So are all five adapters (four hooks and the Aider launcher) and the agents page in `apps/web`.
   Only Claude Code has run inside its real agent, and only against a stack without an App (see
   "Found by running the agent flow"). Next, before anything new: with the App's credentials in a
   local `.env`, mint in the page, install, and see the robot; then run Codex, Gemini and Cursor. A further adapter, if one is wanted, is one more file in `packages/agent-hook`, an entry in `HOOKS`
   and a `hook: true` in `apps/web/src/agents.ts`, a case in the api's contract test, and the
   copied functions added to `tests/shared.test.ts`.

## Decisions already made

- Name: **repofloor** (GitHub org, .com/.dev, npm scope all free as of 2026-10-15).
- License: MIT.
- Lite = GitHub Action + Pages, no server, no secrets beyond `GITHUB_TOKEN`.
- Full = GitHub App (not OAuth App); authorization mirrors GitHub repo access.
- Agents are first-class actors (`kind: "agent"`, id `agent:<owner>:<name>`), fed by editor/CLI hooks (Claude Code `PostToolUse` first).
- Backend language is free; the only shared contract is `@repofloor/protocol` (JSON).

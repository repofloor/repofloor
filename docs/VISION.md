# Vision & decision log

This file preserves the founder's original requests (as stated, 2026-10-15, translated from
Turkish) and every product decision taken since. When a doc and this file disagree, this file
explains *why*; the doc explains *what*. Append, don't rewrite.

## Original requests (Ali Osman, 2026-10-15)

> **1.** An HTML5 page, like a GitHub feature, that shows a real-office-like environment for the
> people and the work in a project — animated. Even show the agents currently working on a
> connected task (e.g. Claude Code) live.

> **2.** I don't want a single language like .NET; it must work for every project on GitHub.
> If auth is needed we add GitHub login, and from there every project the user belongs to becomes
> one office. Organizations are companies; every repo inside is an office inside the company.
> Every character can change their own emoji. There is movement inside the office. People in a
> repo can chat in chat rooms while working. Their own rooms or team rooms can be created.
> Many such features can come — let's design an infrastructure that fits this.
> As a base feature, a more limited but free version on GitHub Pages that anyone can add to
> their own project would be nice.

> **3.** Let's build this as an extensible infrastructure. While developing, make the GitHub repo
> public so anyone can join and contribute. Set up an organization for this repo, create repos
> inside it, and contributors can see the office environment there too.

> **4.** Pick the project name by checking GitHub and the internet — something free, with no
> clashes, usable as a domain later.

> **5.** `github.com/aliosmanmho` is my account; we won't create a new user (the org lives under it).

> **6.** I'll continue the project in Claude Code — give me the files in a form suited to that.

## How each request maps to the codebase

| Request | Where it lives | Status |
|---|---|---|
| Animated office page | `packages/engine`, `apps/demo` | ✅ v0 |
| Live agents (Claude Code etc.) | `Actor.kind = "agent"`, `agent.tool_call` events, robot avatars with tool trail | ✅ protocol + engine; hook adapters in Phase 3 |
| Language-agnostic, any GitHub project | Only contract is JSON (`@repofloor/protocol`); Lite uses GitHub REST only | ✅ |
| GitHub login, every project = office | GitHub App + `Building ▸ Office ▸ Room` hierarchy | 📐 designed (`docs/ARCHITECTURE.md`), Phase 2 |
| Org = company, repo = office | `Building` (org/user) → `Office` (repo) | ✅ protocol; UI in Phase 2 |
| Per-character emoji | `Actor.emoji`, `actor.emoji` event | ✅ protocol + engine; picker UI Phase 2 |
| Movement inside the office | Avatars walk between desk/room/lounge; idle wandering | ✅ v0 (straight lines; A* planned) |
| Chat rooms while working | `chat.message`, `Room` kinds `team/custom/meeting/focus` | ✅ protocol + engine seating; chat service Phase 4 |
| Own rooms / team rooms | `room.created`, team rooms auto from GitHub Teams | ✅ protocol; Phase 4 |
| Extensible infrastructure | Monorepo, engine/reducer/protocol split, mode-agnostic | ✅ |
| Free limited GitHub Pages version | `apps/lite-action` + `office.yml` | ✅ shipped |
| Public repo, community contributions | MIT, CONTRIBUTING, templates, good-first-issues | ✅ |
| Org with repos, contributors see the office | `repofloor` org (to be created), repo dogfoods itself to Pages | ⏳ org creation is manual |
| Clash-free name + domain | Research below | ✅ `repofloor` |
| Claude Code ready | `CLAUDE.md`, `docs/HANDOFF.md` | ✅ |

## Decisions

- **2026-10-15 · Name = repofloor.** Checked GitHub (user/org), `.com`, `.dev`, npm, PyPI — all free; no product with that
  name on the web. Alternatives also free: `gitfloor`, `repolobby`. Rejected (taken somewhere): commitroom, mergeroom,
  pullroom, repotown, pixelfloor (.com), codefloor, repoverse, floorplan, gitcampus (GitHub). Suggested domain: `repofloor.dev`.
- **2026-10-15 · License = MIT.** Maximum contribution; hosted Full mode can still be a product.
- **2026-10-15 · One engine, two modes.** Lite (Action → static) and Full (hosted) share engine, protocol, reducer. Never fork.
- **2026-10-15 · Full mode auth = GitHub App**, not OAuth App; authorization mirrors GitHub repo access, no second ACL.
- **2026-10-15 · Agents are first-class actors**, owned by a human, fed by editor/CLI hooks; only `{tool, target}` leaves the machine.
- **2026-10-15 · Procedural pixel art by default**, no asset pipeline; sprite skins optional later.
- **2026-10-15 · Org lives under @aliosmanmho**; no new GitHub user.
- **2026-10-15 · Not a surveillance tool.** Show *what* people do, never *how long*; detail level is a per-user setting (Full mode).
- ~~**2026-10-15 · First stack for Full mode is open** — Supabase vs. self-hosted Postgres+Redis to be decided in an ADR
  (`docs/adr/0001-full-mode-stack.md`) before `apps/api` starts.~~ Decided below.
- **2026-10-15 · Full mode stack = self-hosted TypeScript on plain Postgres** (`docs/adr/0001-full-mode-stack.md`).
  Supabase was rejected as the *platform*, not as a database: its strongest feature, RLS-authorized Realtime, cannot
  express "can this user read this repo on GitHub" without a mirrored `repo_access` table — a second ACL, which rule 6
  forbids. Redis is deferred (in-process fan-out → Postgres `LISTEN`/`NOTIFY` → Redis only if presence volume demands it).
  The database stays replaceable, so managed Postgres (Neon, RDS, even Supabase's) remains a deployment detail.
  Cost: ~$6-12/month for one VPS, against ~$25/month Supabase Pro. The deciding factor was lock-in: the exit cost from
  this decision is a connection string, and it is cheapest to take now, with no users to migrate.
- **2026-10-15 · Lite aims for ~30s freshness, not real time.** One workflow job (snapshot + deploy
  together), `cancel-in-progress: false` so a running snapshot is never restarted, `pull_request_target`
  so PR events can publish too, and the page re-reads its snapshot every 15s with a conditional request.
  The Actions queue is the floor; sub-second presence stays a Full-mode feature.

- **2026-12-06 · Agent tokens are identities, GitHub still decides** (`docs/adr/0004-agent-tokens.md`). A signed-in
  user mints a token for one repository; only its SHA-256 is stored, so the database still holds no credential. On
  every `POST /agent/events` the service asks GitHub, as the App, whether that user has write access — no permissions
  table, and removing a collaborator stops their robot within a minute. Write, not read: otherwise anyone could seat
  a robot in any public office. Agent events go into the history like any other, tool and truncated target included.

- **2026-10-15 · Realtime = WebSocket via `ws`, fan-out over Postgres `LISTEN`/`NOTIFY`** (`docs/adr/0002-realtime-transport.md`).
  Node has no WebSocket *server*, so the choice was import one or write RFC 6455 ourselves. We import: masking,
  fragmentation, ping/pong and the close handshake are ~300 lines of protocol code on an unauthenticated edge, where a
  length-handling mistake is a denial-of-service hole rather than a bug — a bad trade for one fewer line in
  `package.json`. SSE was close and would have won if 2B were the end of the road, but Phase 4 chat and proximity are
  genuinely bidirectional, and paying for the transport twice is worse than the dependency. Fan-out takes ADR 0001 at
  its word and uses `LISTEN`/`NOTIFY` rather than Redis: no new infrastructure, and the 8000-byte payload cap is met
  by sending events when they fit and a pointer when they do not, the subscriber then reloading the snapshot. `NOTIFY`
  is not durable, which is acceptable because realtime is a speed-up over polling and never the source of truth.
  Every socket is authorized by asking api over HTTP with the caller’s own credentials forwarded, rather than by
  realtime re-running the check: a WebSocket cannot carry an `Authorization` header, so a browser’s only identity is
  the session cookie, and sessions stay in the api’s memory so that no credential is ever written to the database.
  Delegation is therefore the stronger form of “one check”, and realtime ends up holding no credential at all.
  Presence is ephemeral, never written to the snapshot, and needs no protocol change: `actor.upsert` on arrival,
  `actor.leave` on departure (only for viewers GitHub activity does not already place in the office), `idle` for
  someone merely watching. It says who is here, never for how long — rule 6 and the line above it.

- **2026-10-15 · `apps/web` is one origin with the api, and decides nothing about access** (Phase 2C).
  The hosted UI is Vite + TypeScript with no framework: four pages, and the contract is already
  `@repofloor/protocol`. Two things about it were decided rather than inherited. First, it is served from the
  **same hostname** as `apps/api` and `apps/realtime`, behind one reverse proxy that routes `/office/...` by the
  `Upgrade` header — a socket to realtime, a GET to the api. That follows from ADR 0002: a browser's only identity
  is an `HttpOnly`, `SameSite=Lax` cookie, which a cross-site request would simply not carry, so a separately
  hosted front end would be permanently signed out. Second, the page holds **no opinion about who may read what**.
  It renders the api's answer: a 401 offers sign-in, and a 404 says "does not exist, or is not yours" without
  claiming which, because the api refuses to distinguish them and a page that guessed would leak exactly what
  that refusal protects. The same reasoning makes `partial` from `GET /offices` visible rather than swallowed.
  Two items of the visual target came along for free, since they are DOM and not engine work: the per-actor status
  strip and the activity log beside the canvas, which together are most of issue #15.

- **2026-10-16 · No tileset adopted; the office stays procedural.** The floor-plan pass closed the structural half of
  the visual target. The other half is texture, which needs a tileset, and there is no free one this project can use:
  the clearly-CC0 top-down sets are fantasy or prototype art, and the reference’s own free version (LimeZu, Modern
  Interiors free v2.2 — downloaded and read) is licensed for non-commercial projects only. Repofloor is MIT and aimed
  at company repositories, so adopting it would put every commercial user downstream in breach, with no way for us to
  prevent it. The paid version removes that restriction but still forbids redistribution, so an asset is never
  committed here under any option. This is rule 5 working rather than failing: the default has always had to look
  like something with no asset files at all. The asset-independent half of the skin layer (manifest format requiring
  an attribution line, plus the autotiling resolver and its tests) is parked on a branch rather than merged, because
  a capability nothing calls is dead code.

- **2026-10-16 · History and replay, office-level only** (`docs/adr/0003-history-and-replay.md`). A repository
  replayed from its first commit, scrubbable. The reducer being pure and taking its time from `event.at` (rule 2)
  means the replay itself is nearly free — that rule paying for itself three phases later. What is missing is the
  events: Lite throws them away after `replay()`, and Full keeps only ids in `applied_events` for dedup. The
  boundary is the decision that mattered: replay shows an **office**, never a person. No per-person filter, no
  highlighting one contributor through time, no author aggregation. We keep no durations and one snapshot cannot
  answer "how long was Ali at his desk", but a scrubbable year of one person can, by inspection — and rule 6 exists
  to prevent exactly that artifact. Lite gets a bounded version (its collected window); "from the first commit"
  belongs to Full, because doing it in a static file would mean paging years of API on every run.

- **2026-12-06 · Aider is launched, not hooked** (`docs/adr/0005-aider-launcher.md`). The other four agents run a
  command after each tool call; Aider has no such thing, and every option that could stand in for one (the lint
  command, the notification command, a post-commit hook) changes what Aider does or writes into the repository. So
  the Aider adapter is a launcher that starts Aider and follows the chat history file it already writes, reading
  three kinds of line: an edit, a command, a commit. Two costs were accepted knowingly. The user has to start Aider
  differently, where every other agent is set up once. And the adapter reads a file that contains the conversation,
  so the promise becomes "read and not sent" instead of "never given"; it is held by one function and a test with a
  secret in every place a secret could be.

- **2026-12-12 · A second renderer in 3D, as a prototype** (`docs/adr/0006-3d-renderer.md`). Asked for by the
  maintainer: a full 3D office, with characters that will be made for it. It is a renderer beside the flat one, not
  instead of it — same `OfficeState`, same floor plan, same seating (now one pure function both call), so rule 1 is
  what made it possible. Characters sit behind a small contract with a procedural default, so rule 5 still holds and
  a rigged model is an addition. Top-down pixel art stays the settled look; whether 3D becomes a switchable view or
  more is not decided. Characters will be generated with an AI model generator (decided the same day); which one
  is open, and `docs/CHARACTERS.md` lists what its output has to be checked for. Published the same day at `/3d/` on
  this repository's own Pages site, showing this repository; the Lite action is unchanged, so other repositories do
  not get it yet.

- **2026-12-13 · 3D is this repository's front page** (`docs/adr/0007-3d-front-page.md`). Asked for by the
  maintainer: 3D as the page people land on, the right-hand panel visible, the flat page's features kept. Done on
  this repository's site only, in `office.yml`: 3D at the root, the flat office at `/2d/`. The history player and
  event log moved into one module both pages import, so 3D has them too. The Lite action still ships the flat page;
  whether 3D goes into it is still open.

- **2026-12-12 · The office workflow no longer listens to `pull_request_target`.** GitHub now refuses that trigger
  on public repositories unless an Actions policy allows it, so since 2026-12-04 every PR here carried a run that
  failed before it started, and the README told every user to copy the same trigger. Allowing it by policy would
  loosen a security default to save about a minute, so the trigger is gone instead: a PR reaches the office when
  its CI finishes, a merge through the push, and everything else within the hour.

## Open questions (for the next conversation)

- ~~Visual style: pixel-art (current) was chosen implicitly by the prototype; isometric/modern was offered and not decided.~~
  **Settled on top-down pixel art**, with a reference pinned in [`docs/VISUAL_TARGET.md`](VISUAL_TARGET.md) (2026-10-15):
  rooms as real architecture rather than tinted regions, furniture that differs by room kind, a per-actor status strip
  and a running activity log under the canvas. Not scheduled — Phase 2 stays ahead of it, because a prettier floor with
  nothing live on it is worth less than a plain one that updates in a second. The simulated chatter and the
  per-person durations in the reference are explicitly not taken.
- Chat retention, who can create rooms (anyone with write access?), whether rooms are per repo or per org.
- Should Lite also support a *user* building (all my repos on one page) via a profile-repo workflow?

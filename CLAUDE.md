# Repofloor — project memory for Claude Code

A living pixel office for every GitHub repository. Org = building, repo = office, contributors
= avatars at desks, coding agents = robots. Two delivery modes share ONE engine:
**Lite** (GitHub Action → static page on Pages, shipped) and **Full** (hosted, GitHub App,
live presence, rooms, chat, agent telemetry — Phase 2+, not started).

Read `docs/ARCHITECTURE.md` before touching anything beyond a single package.
Current state and next steps: `docs/HANDOFF.md`. Founder's original requests and the decision log: `docs/VISION.md` (append decisions there).
Decisions that need their reasoning kept get an ADR in `docs/adr/NNNN-slug.md` (context, options, decision, consequences) plus a one-paragraph entry in `docs/VISION.md`.

## Commands

```bash
pnpm install                 # Node >= 20, pnpm >= 9
pnpm build                   # packages → demo → lite-action bundle (order matters)
pnpm dev                     # demo with simulated team, http://localhost:5173
pnpm --filter @repofloor/demo3d dev   # the 3D office, http://localhost:5183
pnpm test                    # node --test via tsx (protocol, reducer, lite-action, api)
pnpm typecheck
pnpm smoke                   # 18 checks against a RUNNING compose stack (docker compose up first)
node scripts/icon-png.mjs    # docs/assets/icon.svg -> icon-{16..512}.png. Rerun after changing the SVG.
pnpm --filter @repofloor/reducer test   # single package
```

Playwright screenshot of the demo (used for README / visual checks):
`pnpm --filter @repofloor/demo preview --port 4173` then screenshot `#office` with Playwright.

## Layout

```
packages/protocol   OfficeState / OfficeEvent contract. Plain JSON types, zero deps. PROTOCOL_VERSION semver.
packages/reducer    reduce(state, event), decay(state, now), replay(), githubToEvents(webhook). PURE.
packages/collect    collect(): GitHub REST → OfficeEvent[] → replay → OfficeState. Shared by the Lite action and
                    Full mode’s resync, deliberately one implementation (rule 1). `mode` and `userAgent` are options.
packages/agent-hook Hook scripts that send agent events to apps/api. Each (claude-code.mjs, codex.mjs, gemini.mjs, cursor.mjs, aider.mjs) is ONE plain,
                    dependency-free file (JSDoc + checkJs, no build) so it can be curl'd and run. `targetFor` is the
                    privacy rule. Shared code is COPIED between them; tests/shared.test.ts fails when the copies drift.
                    aider.mjs is a launcher, not a hook (ADR 0005): Aider has none, so it tails Aider's chat history.
packages/engine     Pixi.js v8 renderer. OfficeRenderer.mount/setState/applyEffect. Procedural pixel art.
                    layout.ts is a floor-plan generator (cell grid: wall/door/corridor/open/room) and is tested.
                    seating.ts decides who sits where; pure, tested, and shared with engine3d.
packages/engine3d   PROTOTYPE (ADR 0006). Three.js renderer with the same shape as OfficeRenderer. Reuses the engine's
                    plan and seating through subpath imports (@repofloor/engine/layout, /palette, /seating) — never
                    the package root, which would pull Pixi in. Characters come from a CharacterKit: proceduralKit
                    (boxes, default) or riggedKit (a glTF's { scene, animations }). docs/CHARACTERS.md is the contract.
apps/demo           Vite app; simulator.ts fakes a team + 2 agents. Also the static page Lite publishes.
                    published.ts is the published page's behaviour (find/poll the snapshot, history player, event
                    log) and is imported by demo3d too: it must stay renderer-agnostic (setState/applyEffect only).
apps/demo3d         The 3D office's page (port 5183). Shows a published office-state.json (beside it or one folder up),
                    else the demo's simulator (`?sim` forces it). Not part of Lite. dist/ IS COMMITTED: this repo's
                    office.yml puts it at the ROOT of Pages (ADR 0007), the flat page at /2d/, and builds nothing.
                    `?character=/x.glb` tries a rigged model.
apps/lite-action    GitHub Action. main.ts over @repofloor/collect. dist/index.js IS COMMITTED (esbuild inlines the
                    workspace packages, so nothing resolves @repofloor/* on the runner).
apps/api            GitHub App webhook receiver (Full mode). Signature check → githubToEvents → reduce → GET /office/:owner/:repo.
                    Store and publisher are interfaces with in-memory impls (ADR 0001). resync.ts rebuilds an office
                    from REST as the App on a timer. Agent tokens + POST /agent/events (ADR 0004): the token is an
                    identity, the write check asks GitHub as the App on every event. pg is the only dep.
apps/realtime       ws fan-out per office. OfficeHub (no socket knowledge) + socket.ts (ws) + access.ts
                    (authorizes by asking apps/api, forwarding the caller’s credentials). Presence is in-process,
                    TTL’d, never persisted, and expressed as actor.upsert / actor.leave (ADR 0002).
apps/web            Planned (Full mode). README stub only.
docs/               ARCHITECTURE, PROTOCOL, LITE, ROADMAP, CONTRIBUTING-adjacent docs, HANDOFF
```

## Hard rules

1. **Engine never knows the data source.** It consumes `OfficeState`/`OfficeEvent` only. Lite and Full must not fork.
2. **Reducer is pure.** No I/O, no `Date.now()`; time comes from `event.at`. Every reducer change ships with a test in `packages/reducer/tests/`.
3. **Protocol changes**: additive → bump minor; breaking → bump major in `PROTOCOL_VERSION` and update `docs/PROTOCOL.md`.
4. **`apps/lite-action/dist/index.js` must be rebuilt and committed** whenever `packages/*`, `apps/demo` or `apps/lite-action/src` change (CI checks it: `git diff --exit-code apps/lite-action/dist`). `dist/site/` (the demo build) is committed too; `*.map`, `*.d.ts`, `collect.js`, `main.js` are ignored. **`apps/demo3d/dist` is committed the same way** (CI checks it too) and changes with `packages/engine`, `packages/engine3d`, `packages/reducer`, `packages/protocol`, `apps/demo/src/simulator.ts`, `apps/demo/src/published.ts` or `apps/demo3d`.
5. **Procedural first.** Default visuals need no asset files. Skins/sprite sheets are optional layers later.
6. **Mirror GitHub permissions** in Full mode; never invent a second ACL. Not a surveillance tool: show *what*, not *how long*.
7. ESM only, TypeScript strict (`exactOptionalPropertyTypes` is on except in `packages/engine`, where Pixi types conflict).

## Gotchas

- Pixi v8: `new Application(); await app.init({...})`; Graphics API is `g.rect().fill()`. Don't name a Container subclass field `label` (collides with `Container.label`).
- `Omit<UnionType, K>` collapses the union — use the distributive helper pattern in `apps/lite-action/src/collect.ts`.
- `pnpm -r run build` must build packages before apps; root `build` script already orders it.
- Demo fetches `./office-state.json`; if present (Lite), the simulator is skipped.
- Layout is deterministic from state (`computeLayout`), which is a *floor-plan* generator: it emits a cell grid
  (`wall`/`door`/`corridor`/`open`/`room`) plus desks, rooms and props. `isWalkable` reads that grid, and A* (#5)
  should too. Desk order is by `hash(login)`, not alphabetical, on purpose; people are seated round-robin across
  pods so one pod is never crowded beside an empty one.
- `packages/engine/tests/layout.test.ts` covers the plan's invariants (shell closed, every room reachable through
  its own door, no overlapping rooms, no two actors in one chair). The rest of the engine is still visual and
  untested — the Playwright screenshot workflow is issue #16.
- Status priority table lives in `packages/reducer/src/index.ts` (`PRIORITY`) and `docs/PROTOCOL.md` — keep them in sync.

## Conventions

- Commits: `feat:`, `fix:`, `docs:`, `chore:` prefixes. Small PRs.
- Visual changes → attach a screenshot of `pnpm dev` to the PR.
- Language: code, docs and commit messages in English; the maintainer (Ali Osman, @aliosmanmho) is Turkish-speaking — conversation can be in Turkish.

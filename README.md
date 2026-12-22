<p align="center">
  <img src="docs/assets/office-floorplan.png" alt="A Repofloor office: rooms, desks, and the people at them" width="720" />
</p>

<h1 align="center">
  <img src="docs/assets/icon-64.png" alt="" width="28" height="28" align="absmiddle" />
  Repofloor
</h1>

<p align="center"><b>A living pixel office for every GitHub repository.</b><br/>
Your org is the building, each repo is an office, every contributor has a desk — and your coding agents sit right next to you.</p>

<p align="center">
  <a href="https://github.com/repofloor/repofloor/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/repofloor/repofloor/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-purple.svg"></a>
  <a href="https://repofloor.github.io/repofloor/"><img alt="Office" src="https://img.shields.io/badge/🏢-visit%20our%20office-6d28d9"></a>
</p>

---

## What is this?

Repofloor turns GitHub activity into an animated office, flat pixel art or 3D:

| GitHub | Office |
|---|---|
| Organization / user | 🏬 Building |
| Repository | 🏢 Office |
| GitHub Team / custom room | 🚪 Room (chat, meeting, focus) |
| Contributor | 🧑‍💻 Avatar at a desk, with their chosen emoji |
| Coding agent (Claude Code, Codex, Gemini CLI, …) | 🤖 Robot avatar whose thought bubble shows its last tool calls |
| Push / commit | typing animation |
| PR review requested | walks over with a 🔍 |
| CI running / failed | ⚙️ spinning gear / ❗ and the office lamp turns red |
| Merge | 🎉 confetti |

It ships in two flavours that share the **same engine**:

- **Lite** — free, serverless. A GitHub Action snapshots your repo's recent activity into `office-state.json` and publishes a static office to GitHub Pages. One workflow file, no secrets, no server. *Available now.*
- **Full** — self-hosted. Sign in with GitHub, see every repo you can read as an office, live presence over a WebSocket, and a periodic resync that repairs whatever the webhook stream missed. *Built and running end to end — `docker compose up` brings up Postgres, the API, the realtime fan-out and the web UI behind one origin. Not hosted anywhere yet, so for now you run it yourself; see [docs/OPERATIONS.md](docs/OPERATIONS.md).*

This repository dogfoods itself: **[visit our office →](https://repofloor.github.io/repofloor/)**

Our own office is the **3D** one ([ADR 0007](docs/adr/0007-3d-front-page.md)): drag to turn, right-drag to pan, wheel to zoom, and replay the last days from the panel on the right. The flat office that Lite publishes for every repository is [one click away](https://repofloor.github.io/repofloor/2d/) (drag to pan, scroll or the **+ / −** buttons to zoom, double-click to fit the whole floor), and there is [a simulated team](https://repofloor.github.io/repofloor/?sim) if nobody is in. 3D is not part of Lite yet ([ADR 0006](docs/adr/0006-3d-renderer.md)).

![The 3D office](docs/assets/office3d-closeup.jpg)

## Add the Lite office to your repo (2 minutes)

1. Create `.github/workflows/office.yml`:

```yaml
name: Repofloor office
on:
  push: { branches: [main] }
  schedule: [{ cron: "17 * * * *" }]
  workflow_dispatch:
permissions: { contents: read, pages: write, id-token: write, actions: read, pull-requests: read, issues: read }
concurrency: { group: repofloor-office, cancel-in-progress: false }
jobs:
  office:
    runs-on: ubuntu-latest
    environment: { name: github-pages, url: "${{ steps.deployment.outputs.page_url }}" }
    steps:
      - uses: repofloor/repofloor/apps/lite-action@main
      - uses: actions/upload-pages-artifact@v5
        with: { path: repofloor-site }
      - id: deployment
        uses: actions/deploy-pages@v5
```

2. In the repo's **Settings → Pages**, set *Source* to **GitHub Actions**.
3. Push. Your office is at `https://<owner>.github.io/<repo>/`.

Details, options and the privacy notes are in [docs/LITE.md](docs/LITE.md).

## Run it locally

```bash
pnpm install
pnpm build
pnpm dev          # http://localhost:5173 — the engine on a simulated team and two agents
```

The whole of Full mode, in one command:

```bash
WEBHOOK_SECRET=dev-secret docker compose up --build   # then open http://localhost:8080
WEBHOOK_SECRET=dev-secret pnpm smoke                  # 18 checks against the running stack
```

Pointing it at a real GitHub App takes about ten minutes and is written up, including the
settings that look sensible and break the flow, in [apps/api/README.md](apps/api/README.md).

## Repository layout

```
packages/protocol    Event & state schema — the contract everything speaks     (TypeScript, zero deps)
packages/reducer     GitHub/agent events → OfficeState, pure & deterministic     (shared by Lite and Full)
packages/collect     GitHub REST → events → snapshot. One implementation, used by Lite and by Full's resync
packages/engine      Pixi.js renderer: a floor plan with walls, doorways, rooms and the people in them
packages/engine3d    PROTOTYPE: the same office in 3D (three.js), characters behind a contract → docs/CHARACTERS.md
apps/demo            The engine running on a simulated event stream; also the static page Lite publishes
apps/demo3d          The 3D office's page; the front page of this repository's office, not part of Lite
apps/lite-action     GitHub Action: REST snapshot → office-state.json + static page
apps/api             GitHub App webhooks, snapshots, sign-in                     → docs/ARCHITECTURE.md
apps/realtime        WebSocket fan-out per office, presence                      → docs/adr/0002-realtime-transport.md
apps/web             hosted UI: buildings → offices → office, live on the 2B socket
docs/                Architecture, roadmap, contributing
```

## Contributing

Repofloor is built in the open, and the office you see on our Pages site is the people building it. Start with [CONTRIBUTING.md](CONTRIBUTING.md), pick a [`good first issue`](https://github.com/repofloor/repofloor/labels/good%20first%20issue), say hi in Discussions.

## License

[MIT](LICENSE)

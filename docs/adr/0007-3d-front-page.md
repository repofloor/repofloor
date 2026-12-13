# ADR 0007 — The 3D office is this repository's front page

- **Status:** accepted
- **Date:** 2026-12-13
- **Deciders:** @aliosmanmho (sole maintainer)
- **Touches:** [ADR 0006](0006-3d-renderer.md) ("a renderer beside the flat one, not instead of it"),
  [ADR 0003](0003-history-and-replay.md) (the history player)

## Context

ADR 0006 added a 3D renderer as a prototype and published it at `/3d/` on this repository's Pages
site, behind the flat office. The maintainer then asked for 3D to be the page people land on, with
the panel on the right (replay and event log) visible, and with what the flat page does carried
over. In 3D the published page had no panel and no history player.

## Options

1. **Make 3D the page the Lite action ships.** Every repository's office changes renderer at its
   next run, the action's bundle gains three.js, and the open questions of ADR 0006 (characters,
   whether 3D replaces pixel art) are answered for everyone by a side effect.
2. **Swap the two pages on this repository's site only.** The workflow already assembles the site;
   it puts the 3D page at the root and the flat one in a folder. The action is untouched.
3. **A redirect from the root to `/3d/`.** No page moves, but the root URL changes under the reader
   and the flat office keeps the address it is being retired from.

## Decision

Option 2. On `repofloor.github.io/repofloor/` the root is the 3D office, the flat office is at
`/2d/`, and `/3d/` stays as a second copy because links to it exist. `office-state.json` and
`office-events.json` stay at the root; each page looks for them beside itself and one folder up.

What a published page does beside its picture now lives in one module,
`apps/demo/src/published.ts`: finding the snapshot, polling and ageing it, the history player, the
event log. It drives anything with `setState` and `applyEffect`, so the flat page and the 3D page
run the same code and cannot drift. The 3D page links to the flat one when a site has it.

Under 800 px the 3D page puts the panel below the office instead of hiding it.

## Consequences

- Other repositories are unaffected: the Lite action still ships the flat page. Whether 3D goes
  into the action, as a switch or as the default, is still open (ADR 0006).
- `apps/demo/src/published.ts` is in both committed bundles. A change to it means rebuilding
  `apps/lite-action/dist` and `apps/demo3d/dist`; CI checks both.
- The flat page gained the "one folder up" lookup, which costs a page with no snapshot (the demo)
  one more failed request at load.
- The event log is now written with text nodes in both pages, not `innerHTML`: PR titles and chat
  come from a public repository. In the player the newest event is on top, as it is in the
  simulator's log; before, the player listed oldest first.
- Still different in 3D when this was written: no + / − zoom buttons (added on 2026-12-13, the same
  three buttons as the flat office). Someone
  offline was not drawn at all when this was written; since later the same day they are drawn dimmed,
  as in the flat office, because a replay of a quiet repository was an empty floor.
- The three.js page is this repository's first impression now, while its characters are still the
  procedural ones.

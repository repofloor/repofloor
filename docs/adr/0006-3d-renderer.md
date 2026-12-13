# ADR 0006 — A second renderer in 3D, with characters behind a contract

- **Status:** proposed (prototype); on this repository's own site it became the front page, see [ADR 0007](0007-3d-front-page.md)
- **Date:** 2026-12-12
- **Deciders:** @aliosmanmho (sole maintainer)
- **Touches:** the visual-style decision of 2026-10-15 ("top-down pixel art",
  [VISUAL_TARGET](../VISUAL_TARGET.md)), which this does not overturn

## Context

The office is drawn by `packages/engine`: Pixi, top-down, procedural pixel art. The
maintainer asked for a full 3D office, and said characters will be produced for it, so
whatever draws it has to take characters made elsewhere.

Two things already in the codebase made this cheaper than it sounds. The floor plan
(`computeLayout`) is data — a cell grid, desks, rooms, props — and never knew it was
being drawn flat. And rule 1 means a renderer consumes `OfficeState` and nothing else,
so a second one can exist without either data path changing.

## Options

1. **Isometric drawing inside Pixi.** No new dependency. But the camera cannot turn,
   depth has to be sorted by hand, and rigged characters have no way in: it would be a
   third art style, still 2D.
2. **Replace the Pixi renderer with a 3D one.** One renderer to maintain. But Lite
   publishes a committed static bundle whose default has to stay small and file-free,
   the flat office is the settled look, and a prototype should not be able to break
   what is shipped.
3. **A second renderer beside the first, on three.js.** Same input, same floor plan,
   same public shape (`mount`, `setState`, `applyEffect`, `resetCamera`, `destroy`).
   Costs a second renderer to keep in step.
4. Babylon.js (much larger for no gain here); a React renderer (the project has no
   React); Pixi's own 3D (not released).

## Decision

Option 3, as a prototype: `packages/engine3d`, shown by `apps/demo3d`. Neither is part
of Lite, of `apps/web`, or of any image.

- **The plan and the seating are shared, not copied.** `computeLayout` was already
  pure. Who sits where was private to the flat renderer and read its clock; it is now
  `resolveTargets` in `packages/engine/src/seating.ts`, pure, and both renderers call
  it. The engine exports its pure modules by subpath (`@repofloor/engine/layout`,
  `/palette`, `/seating`) so the 3D bundle does not carry Pixi.
- **Characters are behind a contract** (`CharacterKit` → `Character`): an object with
  its origin at the feet, facing +Z, 1.5 tiles tall, that can be told one of eight
  poses. The office never reaches inside it. `docs/CHARACTERS.md` is the contract as
  an artist needs it.
- **Two kits.** The default is procedural — jointed boxes, no files — so rule 5 holds.
  The other takes a rigged model in the shape a glTF loader returns. It takes the
  loaded model and not a URL, which keeps loaders out of the engine and lets the kit
  be tested with a skinned mesh built in code.
- **The building is boxes**, drawn as two instanced meshes. Walls are cut down to
  glass everywhere but the back, or no room could be seen into.
- **Walking follows the floor.** A straight line took people through glass, so the 3D
  renderer searches the plan's own grid. That is a stopgap inside `engine3d`; pathing
  for both renderers is still issue #5.

## Consequences

- Two renderers have to be kept in step by hand. What keeps them honest is what they
  share: one plan, one seating function, one protocol. Anything visual is theirs.
- three.js is about 178 kB gzipped in the demo (the Pixi demo is about 177 kB), and it
  stays out of the Lite bundle for as long as the 3D office is not offered there.
- **Not decided here:** whether 3D becomes a view the user can switch to, the default,
  or stays a demo. That is the maintainer's.
- **Decided the same day:** characters will be generated with an AI model generator.
  The generator is not chosen; what its output has to be checked for is in
  `docs/CHARACTERS.md`.
- **Published the same day, on this repository's page only:** `/3d/` beside the flat
  office on GitHub Pages. The page reads the snapshot the Lite action already writes
  (`../office-state.json`) and shows the simulated team with `?sim`. It gets there by
  one `cp` in this repository's own `office.yml`, from a committed `apps/demo3d/dist`
  that CI keeps fresh, because that workflow builds nothing. The Lite action, and so
  every other repository's page, is unchanged; offering 3D there is still open.
- **Not verified:** a real exported character. The rigged kit has only met a model
  built in a test.

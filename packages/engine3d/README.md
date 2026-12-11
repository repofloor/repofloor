# @repofloor/engine3d

**Prototype** ([ADR 0006](../../docs/adr/0006-3d-renderer.md)). The office in 3D: the
same `OfficeState`, floor plan and seating as [`@repofloor/engine`](../engine), drawn
with three.js.

![The 3D office](../../docs/assets/office3d-closeup.jpg)

```ts
import { Office3DRenderer } from "@repofloor/engine3d";

const renderer = new Office3DRenderer({ onActorClick: (a) => console.log(a.actor.id) });
await renderer.mount(document.getElementById("office")!);
renderer.setState(state);       // whenever it changes
renderer.applyEffect(event);    // optional: confetti, the CI lamp
```

Characters come from a kit. The default needs no files; a rigged model is one line:

```ts
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { proceduralKit, riggedKit } from "@repofloor/engine3d";

const model = await new GLTFLoader().loadAsync("/character.glb");
new Office3DRenderer({
  characters: riggedKit(model, { accepts: (spec) => spec.kind === "human", fallback: proceduralKit() }),
});
```

What a model has to bring is in [docs/CHARACTERS.md](../../docs/CHARACTERS.md).

| File | What |
|---|---|
| `renderer.ts` | Scene, camera, labels, pointer, walking. The only file that needs a browser. |
| `office.ts` | The building from the floor plan: boxes, two instanced meshes. |
| `character.ts` | The contract: `CharacterKit`, `Character`. |
| `pose.ts` | The eight poses, and which status becomes which. |
| `procedural-kit.ts`, `rigged-kit.ts` | The two kits. |
| `path.ts` | A way between two tiles that does not cross a wall. |

Import the engine's pure modules by subpath (`@repofloor/engine/layout`), never from
its root: the root also exports the Pixi renderer.

`pnpm --filter @repofloor/engine3d test` — 15 tests, no browser.

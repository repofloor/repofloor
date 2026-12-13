# Characters for the 3D office

The 3D office (`packages/engine3d`) does not know what a character looks like. It
asks a **character kit** for one per actor and then only moves it, turns it and names a
pose. Two kits ship:

- `proceduralKit()` — jointed boxes, no files. The default, and what robots always get.
- `riggedKit(model)` — a rigged model with animation clips, which is how characters
  made elsewhere (Blender, a generator, a voxel editor with a rig) come in.

A third kit is one object with one method, `create(spec)`; see
[`character.ts`](../packages/engine3d/src/character.ts).

## What a model has to bring

`riggedKit` takes what a glTF loader resolves to: `{ scene, animations }`. Export
**glTF binary (`.glb`)** with the skeleton, the skin and the clips in one file.

| | Requirement |
|---|---|
| **Facing** | +Z, as glTF defines "front". A model that faces elsewhere is turned with the kit's `yaw` option. |
| **Size and origin** | Anything. The kit measures the model, scales it to 1.5 tiles tall and stands it on the floor, centred. |
| **Clips** | One named `idle` is required. The rest are optional. Names are matched without regard to case, and a file that names them differently is mapped with the `clips` option. |
| **Colours** | A material named `skin`, `shirt`, `hair` or `accent` is recoloured per actor, from the same palette the flat office uses. Any other material is left as it was made. |
| **Fading** | Nothing to bring. Someone offline is drawn at 35% opacity; the kit copies the model's materials per character and fades the copies, so a material that is already see-through keeps its own share. |
| **Chairs** | In the seated clips the hips rest **0.46 tiles above the floor at the model's origin** (about 31% of its height), facing +Z. The office puts the origin on the chair. |

### The poses

| Clip | When | Falls back to |
|---|---|---|
| `idle` | standing with nothing to do | — (required) |
| `walk` | between two places | `idle` |
| `talk` | standing, discussing | `idle` |
| `cheer` | a merge just landed | `idle` |
| `sit` | at a desk or in a room, not working | `idle` |
| `type` | at a desk: coding, reviewing, building, focused | `sit` |
| `sit_talk` | seated in a room, or discussing at a desk | `sit` |
| `slump` | seated and blocked | `sit` |

All of them loop. Walking is moved by the office, so `walk` is walked **in place**.
Which status becomes which pose is `poseFor` in
[`pose.ts`](../packages/engine3d/src/pose.ts); it is the only place that knows.

## Trying one

```bash
pnpm --filter @repofloor/demo3d dev      # http://localhost:5183
```

Put the file somewhere the page can fetch it — `apps/demo3d/public/` is served at `/`
— and open `http://localhost:5183/?character=/my-character.glb`. Add `&yaw=3.14` if it
faces away. The pill in the header lists the clips the file has, or says why it was
refused. Humans get the model; robots stay procedural.

**Do not commit a model you did not make** or whose licence does not allow an MIT
project to redistribute it. The default office has to work with no asset files at all
(rule 5), so a character is always an addition and never a requirement.

## Where the characters will come from

Decided 2026-12-12: **characters are generated with an AI model generator**, not
modelled by hand. Which generator is not chosen yet, and three things about its output
decide how much of this page holds as written. Check them on the first file:

1. **One file, or one file per animation?** `riggedKit` takes one `scene` and a list of
   clips. Clips from other files of the *same rig* can be appended to that list — bone
   names are what a clip is matched by — but the demo's `?character=` loads one file.
2. **What the clips are called.** Generators name them their own way ("Walking",
   "Armature|mixamo.com|Layer0"). That is what the kit's `clips` option is for; once a
   generator is chosen, its names belong here as the default map.
3. **Does `walk` move the model forward?** The office moves a walking character
   itself, so a clip with root motion makes it slide ahead and snap back. It has to be
   exported in place, or the root track dropped on load.

Also expect: no seated clips at all from a stock animation set (everything then falls
back to `idle`, standing on the chair), one baked texture instead of materials named
`skin` or `shirt` (so no per-actor colours), and a licence to read before a generated
file is committed.

## What is not there yet

- Only one model for every human. Several models, chosen per actor, is a kit that
  holds several `riggedKit`s and picks by `spec.id`.
- No separate look per agent provider.
- No blending between an upper-body gesture and a lower-body pose: a pose is one clip.
- It has been tested with a skinned model built in code, **not yet with a real
  exported character**.

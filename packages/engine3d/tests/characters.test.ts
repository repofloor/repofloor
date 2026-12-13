/**
 * The character contract, held to by both kits: the procedural one, and the rigged
 * one driven by a model built here in code — two bones, one skinned box, three clips.
 * That is the shape a glTF loader hands over, so no file is needed to test it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AnimationClip,
  Bone,
  Box3,
  BoxGeometry,
  Float32BufferAttribute,
  Group,
  MeshStandardMaterial,
  NumberKeyframeTrack,
  Skeleton,
  SkinnedMesh,
  Uint16BufferAttribute,
  Vector3,
  type Material,
  type Mesh,
} from "three";
import { CHARACTER_HEIGHT, FADED_OPACITY, type Character, type CharacterSpec } from "../src/character.ts";
import { POSES } from "../src/pose.ts";
import { jointsFor, proceduralKit } from "../src/procedural-kit.ts";
import { riggedKit, type RiggedSource } from "../src/rigged-kit.ts";

const SPEC: CharacterSpec = { id: "ayse", kind: "human", colors: { skin: 0x111111, shirt: 0x222222, hair: 0x333333, accent: 0x444444 } };

function heightOf(character: Character): number {
  character.object.updateMatrixWorld(true);
  return new Box3().setFromObject(character.object).getSize(new Vector3()).y;
}

/** A 4-unit-tall skinned box standing on y = 10, so nothing about it is already right. */
function model(clipNames: string[]): RiggedSource {
  const geometry = new BoxGeometry(1, 4, 1, 1, 4, 1);
  geometry.translate(0, 2, 0);
  const count = geometry.attributes["position"]!.count;
  const indices: number[] = [];
  const weights: number[] = [];
  for (let i = 0; i < count; i++) {
    const upper = geometry.attributes["position"]!.getY(i) > 2 ? 1 : 0;
    indices.push(upper, 0, 0, 0);
    weights.push(1, 0, 0, 0);
  }
  geometry.setAttribute("skinIndex", new Uint16BufferAttribute(indices, 4));
  geometry.setAttribute("skinWeight", new Float32BufferAttribute(weights, 4));

  const hips = new Bone();
  hips.name = "hips";
  const spine = new Bone();
  spine.name = "spine";
  spine.position.y = 2;
  hips.add(spine);

  const shirt = new MeshStandardMaterial({ color: 0xffffff });
  shirt.name = "Shirt";
  const mesh = new SkinnedMesh(geometry, shirt);
  mesh.add(hips);
  mesh.bind(new Skeleton([hips, spine]));

  const scene = new Group();
  mesh.position.y = 10;
  scene.add(mesh);
  const animations = clipNames.map((name, i) => new AnimationClip(name, 1, [new NumberKeyframeTrack("spine.rotation[x]", [0, 1], [0, 0.1 * (i + 1)])]));
  return { scene, animations };
}

test("each pose asks something different of the joints, and a chair lowers the hips", () => {
  const seen = new Set<string>();
  for (const pose of POSES) {
    const j = jointsFor(pose, 0.3);
    for (const value of Object.values(j)) assert.ok(Number.isFinite(value), pose);
    seen.add(JSON.stringify(j));
  }
  assert.equal(seen.size, POSES.length, "no two poses look the same");
  assert.ok(jointsFor("type", 0).hips < jointsFor("idle", 0).hips - 0.05);
  assert.ok(jointsFor("cheer", 0.1).armL < -2, "arms up");
});

test("the procedural character is the promised height, in every kind", async () => {
  for (const kind of ["human", "agent", "bot"] as const) {
    const character = await proceduralKit().create({ ...SPEC, kind });
    assert.ok(Math.abs(heightOf(character) - CHARACTER_HEIGHT) < (kind === "human" ? 0.08 : 0.25), `${kind}: ${heightOf(character)}`);
    for (const pose of POSES) {
      character.setPose(pose);
      character.update(0.1);
    }
    character.dispose();
    assert.equal(character.object.parent, null);
  }
});

test("a rigged model is stood on the floor at the promised height, whatever its units", async () => {
  const character = await riggedKit(model(["idle"])).create(SPEC);
  character.object.updateMatrixWorld(true);
  const box = new Box3().setFromObject(character.object);
  assert.ok(Math.abs(box.getSize(new Vector3()).y - CHARACTER_HEIGHT) < 1e-6);
  assert.ok(Math.abs(box.min.y) < 1e-6, "feet on the floor");
  assert.ok(Math.abs(box.getCenter(new Vector3()).x) < 1e-6);
});

test("a model whose own root was moved, turned and scaled still ends up on the floor", async () => {
  const source = model(["idle"]);
  source.scene.position.set(7, -3, 2);
  source.scene.scale.setScalar(0.01);
  const character = await riggedKit(source).create(SPEC);
  character.object.updateMatrixWorld(true);
  const box = new Box3().setFromObject(character.object);
  const centre = box.getCenter(new Vector3());
  assert.ok(Math.abs(box.getSize(new Vector3()).y - CHARACTER_HEIGHT) < 1e-6);
  assert.ok(Math.abs(box.min.y) < 1e-6 && Math.abs(centre.x) < 1e-6 && Math.abs(centre.z) < 1e-6, JSON.stringify(box));
});

test("a rigged character plays the clip it has, falls back when it has none, and moves", async () => {
  const kit = riggedKit(model(["Idle", "Sit", "Walking"]), { clips: { walk: "walking" } });
  const character = (await kit.create(SPEC)) as Character & { playing: string };
  assert.equal(character.playing, "idle");
  character.setPose("walk");
  assert.equal(character.playing, "walk", "found under the name the file uses");
  character.setPose("type");
  assert.equal(character.playing, "sit", "no typing clip: the nearest it has");
  character.setPose("cheer");
  assert.equal(character.playing, "idle");

  let spine: { rotation: { x: number } } | undefined;
  character.object.traverse((node) => {
    if (node.name === "spine") spine = node;
  });
  character.setPose("sit");
  character.update(0.5);
  character.update(0.4);
  assert.ok(spine && spine.rotation.x > 0.01, "the mixer drives this instance's own bones");
  character.dispose();
});

test("two characters from one model do not share bones or tinted materials", async () => {
  const kit = riggedKit(model(["idle"]));
  const a = await kit.create(SPEC);
  const b = await kit.create({ ...SPEC, id: "can", colors: { ...SPEC.colors, shirt: 0x00ff00 } });
  const shirtOf = (character: Character): MeshStandardMaterial => {
    let found: MeshStandardMaterial | undefined;
    character.object.traverse((node) => {
      if ((node as Mesh).isMesh) found = (node as Mesh).material as MeshStandardMaterial;
    });
    return found!;
  };
  assert.equal(shirtOf(a).color.getHex(), 0x222222, "a material named shirt takes the actor's colour");
  assert.equal(shirtOf(b).color.getHex(), 0x00ff00);
  assert.notEqual(shirtOf(a), shirtOf(b));
});

test("a model without an idle clip is refused, by name", () => {
  assert.throws(() => riggedKit(model(["Dance"])), /needs an "idle" clip.*dance/);
});

test("a kit can dress only some actors and hand the rest on", async () => {
  const kit = riggedKit(model(["idle"]), { accepts: (spec) => spec.kind === "human", fallback: proceduralKit() });
  const human = (await kit.create(SPEC)) as Character & { playing?: string };
  const robot = (await kit.create({ ...SPEC, kind: "agent" })) as Character & { playing?: string };
  assert.equal(human.playing, "idle");
  assert.equal(robot.playing, undefined, "the procedural one has no clips");
  assert.throws(() => riggedKit(model(["idle"]), { accepts: () => false }).create(SPEC), /no `fallback`/);
});

function materialsOf(character: Character): Material[] {
  const found = new Set<Material>();
  character.object.traverse((node) => {
    const mesh = node as Mesh;
    if (!mesh.isMesh) return;
    for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) found.add(m);
  });
  return [...found];
}

test("someone offline is drawn see-through, and solid again when they are back", async () => {
  for (const kit of [proceduralKit(), riggedKit(model(["idle"]))]) {
    const character = await kit.create(SPEC);
    const materials = materialsOf(character);
    assert.ok(materials.length > 0);
    character.setFaded(true);
    for (const m of materials) assert.deepEqual([m.transparent, m.opacity], [true, FADED_OPACITY]);
    character.setFaded(true);
    for (const m of materials) assert.equal(m.opacity, FADED_OPACITY, "asked twice, faded once");
    character.setFaded(false);
    for (const m of materials) assert.deepEqual([m.transparent, m.opacity], [false, 1]);
  }
});

test("fading one character leaves the others made from the same model solid", async () => {
  const source = model(["idle"]);
  const kit = riggedKit(source);
  const a = await kit.create(SPEC);
  const b = await kit.create({ ...SPEC, id: "can" });
  a.setFaded(true);
  for (const m of materialsOf(b)) assert.equal(m.opacity, 1);
  source.scene.traverse((node) => {
    const mesh = node as Mesh;
    if (mesh.isMesh) for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) assert.equal(m.opacity, 1, "the model itself is untouched");
  });
});

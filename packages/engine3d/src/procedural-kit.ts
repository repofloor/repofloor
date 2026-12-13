/**
 * The default character: boxes on joints, no files (rule 5).
 *
 * It is jointed the way a rigged model is — hips, knees, shoulders, elbows, neck — so
 * that the poses the office asks for can be told apart on it. That is what makes it
 * an honest stand-in for the models that will replace it.
 */

import { BoxGeometry, Group, Mesh, MeshStandardMaterial, type Material } from "three";
import { CHARACTER_HEIGHT, SEAT_HEIGHT, type Character, type CharacterKit, type CharacterSpec, FADED_OPACITY } from "./character.js";
import type { Pose } from "./pose.js";

const THIGH = 0.32;
const SHIN = 0.32;
const HIP = THIGH + SHIN;
const TORSO = 0.46;
const HEAD = 0.42;
const UPPER_ARM = 0.22;
const FOREARM = 0.22;

/** One unit box, scaled per part: a character is a few dozen draws of the same mesh. */
const BOX = new BoxGeometry(1, 1, 1);

interface Joints {
  /** Height of the hips above the floor. */
  hips: number;
  lean: number;
  legL: number;
  legR: number;
  kneeL: number;
  kneeR: number;
  armL: number;
  armR: number;
  /** Arms out to the side. */
  spread: number;
  elbowL: number;
  elbowR: number;
  nod: number;
  turn: number;
}

const REST: Joints = { hips: HIP, lean: 0, legL: 0, legR: 0, kneeL: 0, kneeR: 0, armL: 0, armR: 0, spread: 0.06, elbowL: -0.1, elbowR: -0.1, nod: 0, turn: 0 };

/** Where every joint wants to be for a pose at time `t`. Pure, so it can be tested. */
export function jointsFor(pose: Pose, t: number): Joints {
  const seated: Partial<Joints> = { hips: SEAT_HEIGHT + 0.07, legL: -Math.PI / 2, legR: -Math.PI / 2, kneeL: Math.PI / 2, kneeR: Math.PI / 2 };
  switch (pose) {
    case "walk": {
      const swing = Math.sin(t * 9) * 0.7;
      return { ...REST, hips: HIP + Math.abs(Math.cos(t * 9)) * 0.03, legL: -swing, legR: swing, kneeL: Math.max(0, swing) * 0.9, kneeR: Math.max(0, -swing) * 0.9, armL: swing * 0.8, armR: -swing * 0.8, elbowL: -0.3, elbowR: -0.3 };
    }
    case "talk":
      return { ...REST, armR: -0.5 + Math.sin(t * 5) * 0.2, elbowR: -1.3 + Math.sin(t * 7) * 0.3, nod: Math.sin(t * 3) * 0.08, turn: Math.sin(t * 1.3) * 0.25 };
    case "cheer": {
      const hop = Math.abs(Math.sin(t * 7));
      return { ...REST, hips: HIP + hop * 0.22, armL: -2.7 + Math.sin(t * 14) * 0.2, armR: -2.7 - Math.sin(t * 14) * 0.2, spread: 0.35, elbowL: -0.2, elbowR: -0.2, nod: -0.25, kneeL: (1 - hop) * 0.3, kneeR: (1 - hop) * 0.3, legL: -(1 - hop) * 0.15, legR: -(1 - hop) * 0.15 };
    }
    case "sit":
      return { ...REST, ...seated, armL: -0.35, armR: -0.35, elbowL: -0.9, elbowR: -0.9, nod: Math.sin(t * 1.1) * 0.04, turn: Math.sin(t * 0.5) * 0.2 };
    case "type":
      return { ...REST, ...seated, lean: 0.12, armL: -0.55, armR: -0.55, elbowL: -1.15 + Math.sin(t * 19) * 0.09, elbowR: -1.15 + Math.sin(t * 19 + 1.9) * 0.09, nod: 0.12 };
    case "sit_talk":
      return { ...REST, ...seated, armL: -0.35, elbowL: -0.9, armR: -0.6 + Math.sin(t * 5) * 0.2, elbowR: -1.4 + Math.sin(t * 7) * 0.3, nod: Math.sin(t * 3) * 0.08, turn: Math.sin(t * 1.3) * 0.35 };
    case "slump":
      return { ...REST, ...seated, lean: 0.38, armL: -0.9, armR: -0.9, elbowL: -1.5, elbowR: -1.5, nod: 0.55 };
    default:
      return { ...REST, hips: HIP + Math.sin(t * 2.2) * 0.008, armL: Math.sin(t * 1.4) * 0.05, armR: -Math.sin(t * 1.4) * 0.05, turn: Math.sin(t * 0.6) * 0.15 };
  }
}

class ProceduralCharacter implements Character {
  readonly object = new Group();
  #pose: Pose = "idle";
  #t: number;
  #now: Joints = { ...REST };
  #faded = false;
  readonly #materials: Material[] = [];
  readonly #body = new Group();
  readonly #head = new Group();
  readonly #legs: [Group, Group] = [new Group(), new Group()];
  readonly #knees: [Group, Group] = [new Group(), new Group()];
  readonly #arms: [Group, Group] = [new Group(), new Group()];
  readonly #elbows: [Group, Group] = [new Group(), new Group()];

  constructor(spec: CharacterSpec) {
    // Out of step with everyone else, or a room of people breathes in unison.
    this.#t = (hashOf(spec.id) % 1000) / 100;
    const robot = spec.kind !== "human";
    const paint = (color: number, extra: { metalness?: number; roughness?: number; emissive?: number } = {}): MeshStandardMaterial => {
      const m = new MeshStandardMaterial({ color, flatShading: true, roughness: extra.roughness ?? 0.85, metalness: extra.metalness ?? 0, emissive: extra.emissive ?? 0x000000 });
      this.#materials.push(m);
      return m;
    };
    const shell = robot ? paint(0xb8c0cc, { metalness: 0.55, roughness: 0.4 }) : paint(spec.colors.shirt);
    const limb = robot ? paint(0x6b7482, { metalness: 0.5, roughness: 0.5 }) : paint(0x39404f);
    const skin = robot ? shell : paint(spec.colors.skin);
    const accent = paint(spec.colors.accent, robot ? { emissive: spec.colors.accent } : {});

    const part = (parent: Group, material: Material, w: number, h: number, d: number, x: number, y: number, z: number): Mesh => {
      const mesh = new Mesh(BOX, material);
      mesh.scale.set(w, h, d);
      mesh.position.set(x, y, z);
      mesh.castShadow = true;
      parent.add(mesh);
      return mesh;
    };

    this.object.add(this.#body);
    part(this.#body, shell, 0.4, TORSO, 0.24, 0, TORSO / 2, 0);
    if (robot) part(this.#body, accent, 0.14, 0.1, 0.02, 0, TORSO * 0.62, 0.125);

    this.#head.position.set(0, TORSO + 0.02, 0);
    this.#body.add(this.#head);
    if (robot) {
      part(this.#head, shell, 0.4, 0.3, 0.32, 0, 0.15, 0);
      part(this.#head, accent, 0.3, 0.09, 0.02, 0, 0.17, 0.165);
      part(this.#head, limb, 0.03, 0.14, 0.03, 0, 0.37, 0);
      part(this.#head, accent, 0.07, 0.07, 0.07, 0, 0.46, 0);
    } else {
      const hair = paint(spec.colors.hair);
      part(this.#head, skin, HEAD, HEAD, HEAD, 0, HEAD / 2, 0);
      part(this.#head, hair, HEAD + 0.03, 0.11, HEAD + 0.03, 0, HEAD - 0.03, 0);
      part(this.#head, hair, HEAD + 0.03, 0.2, 0.08, 0, HEAD - 0.12, -HEAD / 2 + 0.02);
      const eye = paint(0x1b1e26);
      part(this.#head, eye, 0.045, 0.06, 0.02, -0.075, HEAD * 0.5, HEAD / 2);
      part(this.#head, eye, 0.045, 0.06, 0.02, 0.075, HEAD * 0.5, HEAD / 2);
    }

    for (const side of [0, 1] as const) {
      const sign = side === 0 ? -1 : 1;

      const leg = this.#legs[side];
      leg.position.set(sign * 0.105, 0, 0);
      this.#body.add(leg);
      part(leg, limb, 0.16, THIGH, 0.18, 0, -THIGH / 2, 0);
      const knee = this.#knees[side];
      knee.position.set(0, -THIGH, 0);
      leg.add(knee);
      part(knee, limb, 0.15, SHIN - 0.06, 0.17, 0, -(SHIN - 0.06) / 2, 0);
      part(knee, robot ? shell : paint(0x1f2430), 0.16, 0.07, 0.26, 0, -SHIN + 0.035, 0.04);

      const arm = this.#arms[side];
      arm.position.set(sign * 0.26, TORSO - 0.05, 0);
      this.#body.add(arm);
      part(arm, shell, 0.12, UPPER_ARM, 0.14, 0, -UPPER_ARM / 2, 0);
      const elbow = this.#elbows[side];
      elbow.position.set(0, -UPPER_ARM, 0);
      arm.add(elbow);
      part(elbow, skin, 0.11, FOREARM, 0.13, 0, -FOREARM / 2, 0);
    }

    this.object.scale.setScalar(CHARACTER_HEIGHT / (HIP + TORSO + 0.02 + HEAD));
    this.#apply(jointsFor("idle", this.#t));
  }

  setPose(pose: Pose): void {
    this.#pose = pose;
  }

  update(dt: number): void {
    this.#t += dt;
    const want = jointsFor(this.#pose, this.#t);
    // Ease toward the pose rather than snap: standing up from a chair is a movement.
    const k = 1 - Math.exp(-dt * 12);
    for (const key of Object.keys(want) as Array<keyof Joints>) this.#now[key] += (want[key] - this.#now[key]) * k;
    this.#apply(this.#now);
  }

  #apply(j: Joints): void {
    this.#body.position.y = j.hips;
    this.#body.rotation.x = j.lean;
    this.#legs[0].rotation.x = j.legL - j.lean;
    this.#legs[1].rotation.x = j.legR - j.lean;
    this.#knees[0].rotation.x = j.kneeL;
    this.#knees[1].rotation.x = j.kneeR;
    this.#arms[0].rotation.set(j.armL, 0, -j.spread);
    this.#arms[1].rotation.set(j.armR, 0, j.spread);
    this.#elbows[0].rotation.x = j.elbowL;
    this.#elbows[1].rotation.x = j.elbowR;
    this.#head.rotation.set(j.nod, j.turn, 0);
  }

  setFaded(faded: boolean): void {
    if (faded === this.#faded) return;
    this.#faded = faded;
    for (const m of this.#materials) {
      m.transparent = faded;
      m.opacity = faded ? FADED_OPACITY : 1;
      m.needsUpdate = true;
    }
  }

  dispose(): void {
    for (const m of this.#materials) m.dispose();
    this.object.removeFromParent();
  }
}

function hashOf(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function proceduralKit(): CharacterKit {
  return { create: (spec) => new ProceduralCharacter(spec) };
}

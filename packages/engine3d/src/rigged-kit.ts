/**
 * Characters from a rigged model: a skinned mesh and a set of animation clips.
 *
 * It takes what a glTF loader resolves to — `{ scene, animations }` — and not a URL,
 * so this package needs no loader and the kit can be built from a model made in code,
 * which is how it is tested.
 *
 * What a model has to bring is in `docs/CHARACTERS.md`. In short: one clip named
 * `idle` (the rest are optional and fall back toward it), and materials named `skin`,
 * `shirt`, `hair` or `accent` wherever a character should take an actor's colours.
 */

import { AnimationMixer, Box3, Group, LoopRepeat, Vector3, type AnimationAction, type AnimationClip, type Material, type Mesh, type Object3D } from "three";
import { clone as cloneSkinned } from "three/addons/utils/SkeletonUtils.js";
import { CHARACTER_HEIGHT, type Character, type CharacterColors, type CharacterKit, type CharacterSpec, FADED_OPACITY } from "./character.js";
import { POSES, availablePose, type Pose } from "./pose.js";

export interface RiggedSource {
  scene: Object3D;
  animations: AnimationClip[];
}

export interface RiggedKitOptions {
  /** Clip names in the file, where they are not the pose names themselves. */
  clips?: Partial<Record<Pose, string>>;
  /** Turn, in radians, for a model that does not face +Z. */
  yaw?: number;
  /** Seconds to blend from one clip into the next. Default 0.25. */
  fade?: number;
  /** Which actors this kit dresses; the others go to `fallback`. Default: everyone. */
  accepts?: (spec: CharacterSpec) => boolean;
  fallback?: CharacterKit;
}

const TINTED = ["skin", "shirt", "hair", "accent"] as const;

export function riggedKit(source: RiggedSource, options: RiggedKitOptions = {}): CharacterKit {
  const byName = new Map(source.animations.map((clip) => [clip.name.toLowerCase(), clip]));
  const clips = new Map<Pose, AnimationClip>();
  for (const pose of POSES) {
    const clip = byName.get((options.clips?.[pose] ?? pose).toLowerCase());
    if (clip) clips.set(pose, clip);
  }
  if (!clips.has("idle")) {
    throw new Error(`a rigged character needs an "idle" clip; this model has: ${[...byName.keys()].join(", ") || "none"}`);
  }

  // Measured once, on the model as it was made. Whatever its units, it ends up
  // CHARACTER_HEIGHT tall with its feet on the floor.
  source.scene.updateMatrixWorld(true);
  const box = new Box3().setFromObject(source.scene);
  const size = box.getSize(new Vector3());
  const scale = size.y > 0 ? CHARACTER_HEIGHT / size.y : 1;
  const centre = box.getCenter(new Vector3());

  return {
    create(spec) {
      if (options.accepts && !options.accepts(spec)) {
        if (!options.fallback) throw new Error("riggedKit: `accepts` refused an actor and there is no `fallback`");
        return options.fallback.create(spec);
      }
      return new RiggedCharacter(cloneSkinned(source.scene), clips, spec.colors, {
        scale,
        offset: new Vector3(-centre.x, -box.min.y, -centre.z),
        yaw: options.yaw ?? 0,
        fade: options.fade ?? 0.25,
      });
    },
  };
}

class RiggedCharacter implements Character {
  readonly object = new Group();
  readonly #mixer: AnimationMixer;
  readonly #actions = new Map<Pose, AnimationAction>();
  /** Every material is this character's own copy, kept with how its maker set it. */
  readonly #owned: Array<{ material: Material; transparent: boolean; opacity: number }> = [];
  #faded = false;
  readonly #fade: number;
  #playing: Pose | null = null;

  constructor(model: Object3D, clips: Map<Pose, AnimationClip>, colors: CharacterColors, fit: { scale: number; offset: Vector3; yaw: number; fade: number }) {
    const turned = new Group();
    // Added to where the model's root already is, not put in its place: the offset
    // was measured with the root where its maker left it.
    model.position.add(fit.offset);
    turned.add(model);
    turned.rotation.y = fit.yaw;
    turned.scale.setScalar(fit.scale);
    this.object.add(turned);
    this.#fade = fit.fade;

    model.traverse((node) => {
      const mesh = node as Mesh;
      if (!mesh.isMesh) return;
      mesh.castShadow = true;
      // A skinned mesh is culled by its rest pose, and a seated character is far
      // from where it stood when it was bound.
      mesh.frustumCulled = false;
      // Copied whether it is tinted or not: fading one character must not fade the
      // others made from the same model.
      const tint = (material: Material): Material => {
        const slot = TINTED.find((name) => material.name.toLowerCase() === name);
        const own = material.clone() as Material & { color?: { setHex(hex: number): void } };
        if (slot) own.color?.setHex(colors[slot]);
        this.#owned.push({ material: own, transparent: own.transparent, opacity: own.opacity });
        return own;
      };
      mesh.material = Array.isArray(mesh.material) ? mesh.material.map(tint) : tint(mesh.material);
    });

    this.#mixer = new AnimationMixer(model);
    for (const [pose, clip] of clips) {
      const action = this.#mixer.clipAction(clip);
      action.setLoop(LoopRepeat, Infinity);
      this.#actions.set(pose, action);
    }
    this.setPose("idle");
  }

  /** The clip that is playing, which is the pose asked for or what it fell back to. */
  get playing(): Pose | null {
    return this.#playing;
  }

  setPose(pose: Pose): void {
    const next = availablePose(pose, (p) => this.#actions.has(p));
    if (!next || next === this.#playing) return;
    const to = this.#actions.get(next)!;
    const from = this.#playing ? this.#actions.get(this.#playing) : undefined;
    to.reset().play();
    if (from) to.crossFadeFrom(from, this.#fade, false);
    this.#playing = next;
  }

  setFaded(faded: boolean): void {
    if (faded === this.#faded) return;
    this.#faded = faded;
    for (const { material, transparent, opacity } of this.#owned) {
      material.transparent = faded || transparent;
      material.opacity = faded ? opacity * FADED_OPACITY : opacity;
      material.needsUpdate = true;
    }
  }

  update(dt: number): void {
    this.#mixer.update(dt);
  }

  dispose(): void {
    this.#mixer.stopAllAction();
    this.#mixer.uncacheRoot(this.#mixer.getRoot());
    for (const { material } of this.#owned) material.dispose();
    this.object.removeFromParent();
  }
}

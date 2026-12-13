/**
 * The contract a character has to meet, whoever made it.
 *
 * The office only ever talks to this. The procedural character (`proceduralKit`) and
 * a rigged model loaded from a file (`riggedKit`) are two implementations of it, and
 * a third needs no change anywhere else.
 */

import type { Object3D } from "three";
import type { ActorKind } from "@repofloor/protocol";
import type { Pose } from "./pose.js";

/** How tall a character stands, in tiles. Chairs and desks are built to this. */
export const CHARACTER_HEIGHT = 1.5;
/** How high the hips of a seated character are: the top of a chair's seat. */
/** How much of someone offline is left to see. The flat office dims to the same. */
export const FADED_OPACITY = 0.35;
export const SEAT_HEIGHT = 0.46;

export interface CharacterColors {
  skin: number;
  shirt: number;
  hair: number;
  accent: number;
}

export interface CharacterSpec {
  /** Stable per actor. A kit may use it to vary a character; it must not show it. */
  id: string;
  kind: ActorKind;
  colors: CharacterColors;
}

export interface Character {
  /**
   * What goes in the scene. Its origin is on the floor between the feet, it faces +Z,
   * and standing it is `CHARACTER_HEIGHT` tall. The office moves and turns this
   * object and never reaches inside it.
   */
  readonly object: Object3D;
  /** Idempotent: called every time the state changes, usually with the same pose. */
  setPose(pose: Pose): void;
  /**
   * Draw the character see-through (`FADED_OPACITY`) or solid again: someone offline
   * is still in the office, dimmed. Idempotent. A character fades only materials it
   * owns, so that its neighbours stay solid.
   */
  setFaded(faded: boolean): void;
  /** Advance animations by `dt` seconds. */
  update(dt: number): void;
  /** Release whatever this one character owns. Shared resources belong to the kit. */
  dispose(): void;
}

export interface CharacterKit {
  /** May be asynchronous: a model can still be loading when the first actor arrives. */
  create(spec: CharacterSpec): Character | Promise<Character>;
}

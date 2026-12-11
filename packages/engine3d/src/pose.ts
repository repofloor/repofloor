/**
 * What a character is doing with its body, and how that is chosen.
 *
 * This is the whole contract between the office and a character's animations: a
 * small, fixed list of names. A rigged model brings a clip per name, the procedural
 * character moves its joints per name, and neither knows what a pull request is.
 */

import type { ActivityStatus } from "@repofloor/protocol";

export const POSES = ["idle", "walk", "talk", "cheer", "sit", "type", "sit_talk", "slump"] as const;
export type Pose = (typeof POSES)[number];

/**
 * What to play when a model has no clip for a pose. Only `idle` is required: every
 * chain ends there, so a character with one animation still works everywhere.
 */
const FALLBACK: Record<Pose, Pose | null> = {
  idle: null,
  walk: "idle",
  talk: "idle",
  cheer: "idle",
  sit: "idle",
  type: "sit",
  sit_talk: "sit",
  slump: "sit",
};

export function poseFor(status: ActivityStatus, where: { moving: boolean; seated: boolean }): Pose {
  if (where.moving) return "walk";
  if (status === "celebrating") return "cheer";
  if (where.seated) {
    switch (status) {
      case "coding":
      case "building":
      case "reviewing":
      case "focus":
        return "type";
      case "discussing":
      case "in_room":
        return "sit_talk";
      case "blocked":
        return "slump";
      default:
        return "sit";
    }
  }
  return status === "discussing" || status === "in_room" ? "talk" : "idle";
}

/** The pose to actually play, given which ones a model has. */
export function availablePose(pose: Pose, has: (pose: Pose) => boolean): Pose | null {
  for (let p: Pose | null = pose; p; p = FALLBACK[p]) if (has(p)) return p;
  return null;
}

/** Poses in which the hips rest on a chair. */
export function isSeatedPose(pose: Pose): boolean {
  return pose === "sit" || pose === "type" || pose === "sit_talk" || pose === "slump";
}

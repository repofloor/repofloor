/**
 * Where each actor stands or sits: one tile per actor, from the state and the floor
 * plan alone.
 *
 * Pure, and shared on purpose. Every renderer of the same office has to put the same
 * person in the same chair, so this is not something a renderer gets to decide.
 */

import type { ActorState, OfficeState } from "@repofloor/protocol";
import type { Layout } from "./layout.js";
import { hash } from "./palette.js";

export interface Tile {
  tx: number;
  ty: number;
}

/**
 * @param epoch A slowly changing integer (the 2D renderer uses a third of a minute of
 *   its own clock). It only decides which idle people have drifted to the lounge, so
 *   that they wander now and then without the function reading a clock itself.
 */
export function resolveTargets(state: OfficeState, layout: Layout, epoch: number): Map<string, Tile> {
  const out = new Map<string, Tile>();
  const taken = new Set<string>();
  for (const a of state.actors) {
    let t = targetFor(a, state, layout, epoch);
    for (let i = 1; taken.has(`${t.tx},${t.ty}`) && i <= 12; i++) {
      // Deterministic nudge: right, left, right… then down a row. Two tiles at a
      // time, because an avatar is nearly a tile wide and a one-tile nudge leaves
      // the two of them still on top of each other — which looked like a seating
      // bug rather than like the collision it is.
      const dx = (i % 2 ? 1 : -1) * Math.ceil(i / 2) * 2;
      const tx = clamp(t.tx + dx, 1, layout.cols - 2);
      const ty = clamp(t.ty + (i > 6 ? 1 : 0), 1, layout.rows - 2);
      t = { tx, ty };
    }
    taken.add(`${t.tx},${t.ty}`);
    out.set(a.actor.id, t);
  }
  return out;
}

/** Spread loungers across the lounge by a stable index instead of a hash. */
function loungeSpot(a: ActorState, state: OfficeState, layout: Layout): Tile {
  const ids = state.actors.map((x) => x.actor.id).sort();
  const i = Math.max(0, ids.indexOf(a.actor.id));
  const l = layout.lounge;
  return { tx: l.tx + (i % l.tw), ty: l.ty + (Math.floor(i / l.tw) % Math.max(1, l.th)) };
}

function targetFor(a: ActorState, state: OfficeState, layout: Layout, epoch: number): Tile {
  if (a.roomId) {
    const box = layout.rooms.find((r) => r.room.id === a.roomId);
    if (box) {
      // seat by index among the room's occupants, so two people never share a chair
      const occupants = state.actors
        .filter((x) => x.roomId === a.roomId)
        .map((x) => x.actor.id)
        .sort();
      const idx = Math.max(0, occupants.indexOf(a.actor.id));
      return box.seats[idx % box.seats.length]!;
    }
  }
  const desk = layout.desks.find((d) => d.actorId === a.actor.id);
  if (desk) {
    if (a.status === "idle" && hash(a.actor.id + epoch) % 3 === 0) {
      // idle people occasionally hang out in the lounge
      return loungeSpot(a, state, layout);
    }
    return { tx: desk.tx, ty: desk.ty };
  }
  return loungeSpot(a, state, layout);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

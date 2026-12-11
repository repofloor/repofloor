/**
 * Who sits where. Shared by every renderer of an office, so two of them can never
 * put the same person in different chairs.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyOfficeState, type ActivityStatus, type OfficeState } from "@repofloor/protocol";
import { computeLayout, isWalkable } from "../src/layout.ts";
import { resolveTargets } from "../src/seating.ts";

const OFFICE = "repofloor/repofloor";

function office(statuses: ActivityStatus[], rooms = 2): OfficeState {
  const s = emptyOfficeState({ id: "repofloor", name: "repofloor", kind: "organization" }, { id: OFFICE, buildingId: "repofloor", name: "repofloor", private: false }, "full");
  statuses.forEach((status, i) => s.actors.push({ actor: { id: `dev-${i}`, kind: "human" }, status, lastSeen: "2026-12-11T09:00:00.000Z" }));
  for (let i = 0; i < rooms; i++) s.rooms.push({ id: `${OFFICE}#room-${i}`, officeId: OFFICE, kind: "meeting", name: `room ${i}` });
  return s;
}

test("someone working is at their own desk", () => {
  const state = office(["coding", "reviewing", "building", "blocked"]);
  const layout = computeLayout(state);
  const targets = resolveTargets(state, layout, 0);
  for (const a of state.actors) {
    const desk = layout.desks.find((d) => d.actorId === a.actor.id)!;
    assert.deepEqual(targets.get(a.actor.id), { tx: desk.tx, ty: desk.ty });
  }
});

test("people in a room take different seats of that room", () => {
  const state = office(Array(5).fill("in_room"));
  const layout = computeLayout(state);
  const box = layout.rooms[1]!;
  for (const a of state.actors) a.roomId = box.room.id;
  const targets = [...resolveTargets(state, layout, 0).values()];
  assert.equal(new Set(targets.map((t) => `${t.tx},${t.ty}`)).size, 5);
  for (const t of targets) assert.ok(box.seats.some((s) => s.tx === t.tx && s.ty === t.ty));
});

test("nobody shares a tile, however many are idle or without a desk, at any epoch", () => {
  const state = office(Array(40).fill("idle"));
  state.actors.push({ actor: { id: "ci-bot", kind: "bot" }, status: "offline", lastSeen: "2026-12-11T09:00:00.000Z" });
  const layout = computeLayout(state);
  let wandered = false;
  for (let epoch = 0; epoch < 6; epoch++) {
    const targets = resolveTargets(state, layout, epoch);
    assert.equal(targets.size, state.actors.length);
    const tiles = [...targets.values()];
    assert.equal(new Set(tiles.map((t) => `${t.tx},${t.ty}`)).size, tiles.length, `epoch ${epoch}`);
    for (const t of tiles) assert.ok(isWalkable(layout, t.tx, t.ty), `epoch ${epoch}: ${t.tx},${t.ty}`);
    if (state.actors.some((a) => layout.desks.some((d) => d.actorId === a.actor.id && (d.tx !== targets.get(a.actor.id)!.tx || d.ty !== targets.get(a.actor.id)!.ty)))) wandered = true;
  }
  assert.ok(wandered, "idle people do drift to the lounge");
});

test("the same state, plan and epoch always give the same seats", () => {
  const state = office(["idle", "coding", "idle", "discussing", "idle"]);
  const layout = computeLayout(state);
  assert.deepEqual([...resolveTargets(state, layout, 3)], [...resolveTargets(state, layout, 3)]);
});

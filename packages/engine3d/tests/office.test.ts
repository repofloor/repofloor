/**
 * The parts of the 3D office that need no browser: which pose a status becomes, the
 * way between two tiles, where the chairs are, and the scene the floor plan turns into.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { InstancedMesh, Mesh } from "three";
import { emptyOfficeState, type ActivityStatus, type OfficeState } from "@repofloor/protocol";
import { cellAt, computeLayout, isWalkable } from "@repofloor/engine/layout";
import { resolveTargets } from "@repofloor/engine/seating";
import { buildOffice, seatAt, tileCentre } from "../src/office.ts";
import { findPath } from "../src/path.ts";
import { POSES, availablePose, isSeatedPose, poseFor } from "../src/pose.ts";

const OFFICE = "o/r";

function office(people: number, rooms: Array<"team" | "meeting" | "focus"> = ["team", "meeting", "focus"]): OfficeState {
  const s = emptyOfficeState({ id: "o", name: "o", kind: "organization" }, { id: OFFICE, buildingId: "o", name: "r", private: false }, "full");
  for (let i = 0; i < people; i++) {
    s.actors.push({ actor: { id: `p${i}`, kind: "human" }, status: "coding", lastSeen: "2026-12-11T10:00:00.000Z" });
  }
  rooms.forEach((kind, i) => s.rooms.push({ id: `${OFFICE}#${kind}${i}`, officeId: OFFICE, kind, name: kind }));
  return s;
}

test("walking wins over everything, and a chair changes what working looks like", () => {
  const all: ActivityStatus[] = ["offline", "idle", "coding", "reviewing", "discussing", "building", "blocked", "celebrating", "in_room", "focus"];
  for (const status of all) {
    assert.equal(poseFor(status, { moving: true, seated: false }), "walk", status);
    assert.equal(isSeatedPose(poseFor(status, { moving: false, seated: false })), false, `${status} standing`);
    if (status !== "celebrating") assert.equal(isSeatedPose(poseFor(status, { moving: false, seated: true })), true, `${status} seated`);
  }
  assert.equal(poseFor("coding", { moving: false, seated: true }), "type");
  assert.equal(poseFor("blocked", { moving: false, seated: true }), "slump");
  assert.equal(poseFor("in_room", { moving: false, seated: true }), "sit_talk");
  assert.equal(poseFor("discussing", { moving: false, seated: false }), "talk");
  assert.equal(poseFor("celebrating", { moving: false, seated: true }), "cheer", "nobody celebrates sitting down");
});

test("a model with only an idle clip can still be asked for every pose", () => {
  for (const pose of POSES) assert.equal(availablePose(pose, (p) => p === "idle"), "idle", pose);
  assert.equal(availablePose("type", (p) => p === "idle" || p === "sit"), "sit", "the nearest thing it has");
  assert.equal(availablePose("type", () => false), null);
});

test("a path stays on the floor, turns only at corners, and ends where it was asked to", () => {
  const layout = computeLayout(office(9));
  const from = { tx: layout.entrance.tx, ty: layout.entrance.ty - 1 };
  for (const box of layout.rooms) {
    const to = box.seats[0]!;
    const path = findPath(layout, from, to);
    assert.deepEqual(path.at(-1), to, box.room.name);

    // Walk it tile by tile: every tile is floor, so nobody goes through glass.
    let at = from;
    let throughDoor = false;
    for (const corner of path) {
      assert.ok(corner.tx === at.tx || corner.ty === at.ty, "legs are straight");
      while (at.tx !== corner.tx || at.ty !== corner.ty) {
        at = { tx: at.tx + Math.sign(corner.tx - at.tx), ty: at.ty + Math.sign(corner.ty - at.ty) };
        assert.ok(isWalkable(layout, at.tx, at.ty), `${at.tx},${at.ty} is floor`);
        if (cellAt(layout, at.tx, at.ty) === "door") throughDoor = true;
      }
    }
    assert.ok(throughDoor, "a room is entered by its door");
  }
  assert.deepEqual(findPath(layout, from, from), []);
  assert.deepEqual(findPath(layout, from, { tx: 0, ty: 0 }), [{ tx: 0, ty: 0 }], "no way: go straight rather than stand still");
});

test("every desk and every room seat is a chair facing what it belongs to", () => {
  const layout = computeLayout(office(9));
  for (const d of layout.desks) {
    const seat = seatAt(layout, d)!;
    const centre = tileCentre(d);
    assert.equal(seat.x, centre.x);
    // Pulled in toward the desk, and facing it.
    assert.equal(Math.sign(seat.z - centre.z), d.facing === "down" ? 1 : -1);
    assert.equal(seat.yaw, d.facing === "down" ? 0 : Math.PI);
  }
  for (const box of layout.rooms) for (const s of box.seats) assert.ok(seatAt(layout, s), "a room seat is a chair");
  assert.equal(seatAt(layout, { tx: layout.lounge.tx, ty: layout.lounge.ty }), null, "nobody sits in the corridor");
});

test("everyone the plan seats ends up on a chair", () => {
  const state = office(7);
  const layout = computeLayout(state);
  state.actors[0]!.roomId = layout.rooms[1]!.room.id;
  const targets = resolveTargets(state, layout, 0);
  for (const a of state.actors) assert.ok(seatAt(layout, targets.get(a.actor.id)!), a.actor.id);
});

test("the building is two instanced meshes, a screen per desk and one lamp", () => {
  const layout = computeLayout(office(9));
  const built = buildOffice(layout);
  const instanced = built.group.children.filter((c) => c instanceof InstancedMesh) as InstancedMesh[];
  const single = built.group.children.filter((c) => c instanceof Mesh && !(c instanceof InstancedMesh));
  assert.equal(instanced.length, 2, "solid and glass");
  assert.equal(instanced.reduce((n, m) => n + m.count, 0), built.boxes);
  assert.equal(single.length, layout.desks.length + 1, "screens and the CI lamp");
  assert.ok(built.boxes >= layout.cols * layout.rows, "at least a floor tile per cell");
  assert.ok(built.board, "the plan has a wall board");

  // No screen for someone without a desk is not an error.
  built.setMonitor("nobody", "human");
  built.setMonitor(layout.desks[0]!.actorId, "agent");
  built.setLamp("failure");
  built.setLampLevel(0.5);
  built.dispose();
});

test("an office with no rooms and nobody in it still builds", () => {
  const layout = computeLayout(office(0, []));
  const built = buildOffice(layout);
  assert.ok(built.boxes > 0);
  built.dispose();
});

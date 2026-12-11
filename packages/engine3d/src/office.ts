/**
 * The building itself: floor, walls, glass, furniture — from the floor plan alone.
 *
 * Everything here is a box. That keeps the default office free of asset files
 * (rule 5), makes the whole static scene two draw calls, and gives it one look with
 * the procedural characters. Nothing in this file needs a browser, so the scene it
 * builds is tested in Node.
 */

import { BoxGeometry, Color, Group, InstancedMesh, Matrix4, Mesh, MeshStandardMaterial, Object3D } from "three";
import type { CiStatus } from "@repofloor/protocol";
import { cellAt, type Layout } from "@repofloor/engine/layout";
import type { Tile } from "@repofloor/engine/seating";
import { SEAT_HEIGHT } from "./character.js";

/** Daylight, and desaturated: colour is still reserved for people. */
export const PALETTE3D = {
  slab: 0x3a3f4b,
  open: [0xc9a77c, 0xc19f74],
  corridor: [0xb4bac5, 0xaab0bc],
  roomTeam: [0x7b8ea3, 0x75889d],
  roomMeeting: [0x77968f, 0x719089],
  roomFocus: [0x8a80a6, 0x847aa0],
  mat: 0x4b5563,
  wall: 0xe8e4dc,
  wallBack: 0xd9d4ca,
  rail: 0x8f96a3,
  glass: 0xa9d3e6,
  desk: 0xa9774c,
  deskEdge: 0x8b5e3c,
  screen: 0x596273,
  chair: 0x3f4a5e,
  chairBase: 0x2a303c,
  metal: 0x8b94a3,
  metalDark: 0x5a6372,
  monitor: 0x1b1e26,
  monitorOff: 0x2a2f3a,
  monitorOn: 0x7fd3ff,
  monitorAgent: 0xb98cff,
  paper: 0xf3f4f6,
  pot: 0xb2623a,
  plant: [0x3fa35b, 0x2f8a4a, 0x56b86f],
  sofa: 0x6d6480,
  cushion: 0x8b82a3,
  coffee: 0x7a4a2b,
  ok: 0x4ade80,
  warn: 0xfacc15,
  bad: 0xf87171,
  unknown: 0x9aa3b5,
} as const;

export const WALL_HEIGHT = 1.5;
const WALL_T = 0.28;
const DESK_TOP = 0.76;
/** How far a chair is pulled in toward its desk from the middle of its tile. */
const PULL_IN = 0.14;

export interface Seat {
  x: number;
  z: number;
  /** Rotation about the vertical axis; 0 faces +Z. */
  yaw: number;
}

/** The middle of a tile, in world units. One tile is one unit. */
export function tileCentre(tile: Tile): { x: number; z: number } {
  return { x: tile.tx + 0.5, z: tile.ty + 0.5 };
}

/** The chair on a tile, if there is one: where to sit and which way to face. */
export function seatAt(layout: Layout, tile: Tile): Seat | null {
  const desk = layout.desks.find((d) => d.tx === tile.tx && d.ty === tile.ty);
  if (desk) return seat(tile, desk.facing === "down" ? 1 : -1);
  for (const box of layout.rooms) {
    if (box.seats.some((s) => s.tx === tile.tx && s.ty === tile.ty)) return seat(tile, tile.ty < box.ty + 2 ? 1 : -1);
  }
  return null;
}

function seat(tile: Tile, dir: 1 | -1): Seat {
  const c = tileCentre(tile);
  return { x: c.x, z: c.z + dir * PULL_IN, yaw: dir === 1 ? 0 : Math.PI };
}

export interface Office3D {
  readonly group: Group;
  /** Where the wall board's text goes: centre, size, and it faces +Z. */
  readonly board: { x: number; y: number; z: number; w: number; h: number } | null;
  setMonitor(actorId: string, lit: "off" | "human" | "agent"): void;
  setLamp(status: CiStatus | undefined): void;
  /** 0..1, for the blink while CI runs and the flash when it fails. */
  setLampLevel(level: number): void;
  /** How many boxes the static scene is made of. For tests and for curiosity. */
  readonly boxes: number;
  dispose(): void;
}

/** Boxes collected first and drawn as one instanced mesh. */
class Boxes {
  readonly #items: Array<{ w: number; h: number; d: number; x: number; y: number; z: number; color: number }> = [];

  /** `y` is the bottom of the box: furniture is described from the floor up. */
  add(w: number, h: number, d: number, x: number, y: number, z: number, color: number): void {
    this.#items.push({ w, h, d, x, y: y + h / 2, z, color });
  }

  get count(): number {
    return this.#items.length;
  }

  build(geometry: BoxGeometry, material: MeshStandardMaterial): InstancedMesh {
    const mesh = new InstancedMesh(geometry, material, this.#items.length);
    const m = new Matrix4();
    const c = new Color();
    this.#items.forEach((b, i) => {
      m.makeScale(b.w, b.h, b.d).setPosition(b.x, b.y, b.z);
      mesh.setMatrixAt(i, m);
      mesh.setColorAt(i, c.setHex(b.color));
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    return mesh;
  }
}

export function buildOffice(layout: Layout): Office3D {
  const solid = new Boxes();
  const glass = new Boxes();
  const group = new Group();
  const geometry = new BoxGeometry(1, 1, 1);
  const owned: Array<{ dispose(): void }> = [geometry];
  const P = PALETTE3D;

  // ── floor ──────────────────────────────────────────────────────────────────
  solid.add(layout.cols + 0.4, 0.2, layout.rows + 0.4, layout.cols / 2, -0.26, layout.rows / 2, P.slab);
  for (let ty = 0; ty < layout.rows; ty++) {
    for (let tx = 0; tx < layout.cols; tx++) {
      const cell = cellAt(layout, tx, ty);
      const alt = (tx + ty) % 2;
      let tones: readonly number[] = P.open;
      if (cell === "corridor" || cell === "door" || cell === "wall") tones = P.corridor;
      else if (cell === "room") {
        const kind = layout.rooms[layout.roomIndex[ty * layout.cols + tx] ?? -1]?.room.kind;
        tones = kind === "meeting" ? P.roomMeeting : kind === "focus" ? P.roomFocus : P.roomTeam;
      }
      // Planks run east-west on the open floor; everything else is square tiles.
      const plank = tones === P.open;
      solid.add(plank ? 1 : 0.97, 0.06, 0.97, tx + 0.5, -0.06, ty + 0.5, tones[plank ? ty % 2 : alt]!);
    }
  }

  // ── walls ──────────────────────────────────────────────────────────────────
  // A wall is drawn from its neighbours: a post in the middle of the tile and an arm
  // toward every side that continues it. That is what turns corners and stops at
  // doorways without a special case for either.
  const joins = (tx: number, ty: number): boolean => {
    const c = cellAt(layout, tx, ty);
    return c === "wall" || c === "door";
  };
  // Two rooms side by side each bring their own wall, so two runs lie against each
  // other. They are two walls, not a ladder: a tile in the middle of a run does not
  // reach across to a tile in the middle of the run beside it.
  const runsNorthSouth = (tx: number, ty: number): boolean => joins(tx, ty - 1) && joins(tx, ty + 1);
  const runsEastWest = (tx: number, ty: number): boolean => joins(tx - 1, ty) && joins(tx + 1, ty);
  for (let ty = 0; ty < layout.rows; ty++) {
    for (let tx = 0; tx < layout.cols; tx++) {
      const cell = cellAt(layout, tx, ty);
      if (cell !== "wall" && cell !== "door") continue;
      const cx = tx + 0.5;
      const cz = ty + 0.5;
      const back = ty === 0;
      const outer = back || tx === 0 || ty === layout.rows - 1 || tx === layout.cols - 1;
      // The back wall is solid — it carries the board — and everything else is cut
      // down to glass, or the rooms could not be seen into from any angle.
      const base = back ? WALL_HEIGHT : outer ? 0.7 : 0.42;
      const piece = (w: number, d: number, x: number, z: number): void => {
        if (cell === "wall") {
          solid.add(w, base, d, x, 0, z, back ? P.wallBack : P.wall);
          if (base < WALL_HEIGHT) glass.add(w * (w > d ? 1 : 0.4), WALL_HEIGHT - base, d * (d > w ? 1 : 0.4), x, base, z, P.glass);
        }
        solid.add(w, 0.04, d, x, WALL_HEIGHT, z, P.rail);
      };
      const arm = 0.5 - WALL_T / 2;
      const along = (dx: number, dz: number): void => {
        if (!joins(tx + dx, ty + dz)) return;
        if (dx && runsNorthSouth(tx, ty) && runsNorthSouth(tx + dx, ty)) return;
        if (dz && runsEastWest(tx, ty) && runsEastWest(tx, ty + dz)) return;
        const offset = WALL_T / 2 + arm / 2;
        piece(dx ? arm : WALL_T, dz ? arm : WALL_T, cx + dx * offset, cz + dz * offset);
      };
      if (cell === "wall") piece(WALL_T, WALL_T, cx, cz);
      else if (joins(tx - 1, ty) || joins(tx + 1, ty)) solid.add(1, 0.06, WALL_T, cx, WALL_HEIGHT, cz, P.rail);
      else solid.add(WALL_T, 0.06, 1, cx, WALL_HEIGHT, cz, P.rail);
      if (cell === "wall") {
        along(1, 0);
        along(-1, 0);
        along(0, 1);
        along(0, -1);
      }
    }
  }
  solid.add(0.9, 0.02, 0.6, layout.entrance.tx + 0.5, 0, layout.entrance.ty - 0.4, P.mat);

  // ── desks ──────────────────────────────────────────────────────────────────
  const chair = (s: Seat): void => {
    const dir = s.yaw === 0 ? 1 : -1;
    solid.add(0.4, 0.05, 0.4, s.x, 0, s.z, P.chairBase);
    solid.add(0.08, SEAT_HEIGHT - 0.12, 0.08, s.x, 0.05, s.z, P.chairBase);
    solid.add(0.46, 0.07, 0.46, s.x, SEAT_HEIGHT - 0.07, s.z, P.chair);
    solid.add(0.44, 0.5, 0.07, s.x, SEAT_HEIGHT + 0.04, s.z - dir * 0.24, P.chair);
  };

  const monitors = new Map<string, MeshStandardMaterial>();
  const tops = new Set<string>();
  for (const d of layout.desks) {
    const dir = d.facing === "down" ? 1 : -1;
    const deskZ = d.ty + dir + 0.5;
    for (let x = d.tx - 1; x <= d.tx + 1; x++) {
      const key = `${x},${d.ty + dir}`;
      if (tops.has(key)) continue;
      tops.add(key);
      solid.add(1, 0.06, 0.96, x + 0.5, DESK_TOP - 0.06, deskZ, P.desk);
      solid.add(1, 0.05, 0.9, x + 0.5, DESK_TOP - 0.11, deskZ, P.deskEdge);
      // The screen between two people who face each other.
      solid.add(1, 0.34, 0.04, x + 0.5, DESK_TOP, deskZ, P.screen);
    }
    for (const x of [d.tx - 1 + 0.05, d.tx + 2 - 0.05]) {
      const key = `leg${x.toFixed(2)},${d.ty + dir}`;
      if (tops.has(key)) continue;
      tops.add(key);
      solid.add(0.06, DESK_TOP - 0.11, 0.8, x, 0, deskZ, P.metalDark);
    }

    const cx = d.tx + 0.5;
    const mz = deskZ - dir * 0.16;
    solid.add(0.2, 0.02, 0.14, cx, DESK_TOP, mz, P.monitor);
    solid.add(0.05, 0.14, 0.04, cx, DESK_TOP, mz, P.monitor);
    solid.add(0.58, 0.36, 0.04, cx, DESK_TOP + 0.12, mz, P.monitor);
    solid.add(0.34, 0.02, 0.11, cx, DESK_TOP, deskZ - dir * 0.36, P.metalDark);
    solid.add(0.05, 0.02, 0.08, cx + 0.26, DESK_TOP, deskZ - dir * 0.36, P.paper);

    const material = new MeshStandardMaterial({ color: P.monitorOff, emissive: 0x000000, roughness: 0.4 });
    const screen = new Mesh(geometry, material);
    screen.scale.set(0.52, 0.3, 0.012);
    screen.position.set(cx, DESK_TOP + 0.3, mz - dir * 0.024);
    group.add(screen);
    monitors.set(d.actorId, material);
    owned.push(material);

    chair(seat({ tx: d.tx, ty: d.ty }, dir));
  }

  // ── rooms ──────────────────────────────────────────────────────────────────
  for (const box of layout.rooms) {
    for (const s of box.seats) chair(seat(s, s.ty < box.ty + 2 ? 1 : -1));
  }

  // ── props ──────────────────────────────────────────────────────────────────
  let board: Office3D["board"] = null;
  const lampMaterial = new MeshStandardMaterial({ color: P.unknown, emissive: P.unknown, emissiveIntensity: 0.9, roughness: 0.5 });
  owned.push(lampMaterial);
  const wallFace = 0.5 + WALL_T / 2;
  for (const p of layout.props) {
    const x = p.tx + 0.5;
    const z = p.ty + 0.5;
    switch (p.kind) {
      case "plant":
        solid.add(0.4, 0.34, 0.4, x, 0, z, P.pot);
        solid.add(0.56, 0.3, 0.56, x, 0.34, z, P.plant[0]);
        solid.add(0.4, 0.3, 0.4, x + 0.05, 0.64, z - 0.03, P.plant[1]);
        solid.add(0.22, 0.26, 0.22, x - 0.04, 0.94, z + 0.04, P.plant[2]);
        break;
      case "coffee":
        solid.add(0.95, 0.8, 0.6, x, 0, z, P.metalDark);
        solid.add(1, 0.05, 0.66, x, 0.8, z, P.paper);
        solid.add(0.36, 0.42, 0.34, x - 0.2, 0.85, z, P.monitor);
        solid.add(0.1, 0.12, 0.1, x + 0.22, 0.85, z + 0.05, P.coffee);
        break;
      case "printer":
        solid.add(0.8, 0.5, 0.6, x, 0, z, P.metalDark);
        solid.add(0.72, 0.26, 0.54, x, 0.5, z, P.paper);
        solid.add(0.5, 0.02, 0.3, x, 0.76, z + 0.06, P.metal);
        break;
      case "cabinet":
        solid.add(0.9, 1.1, 0.5, x, 0, p.ty + 0.27, P.metal);
        for (const y of [0.2, 0.55, 0.9]) solid.add(0.3, 0.04, 0.04, x, y, p.ty + 0.54, P.metalDark);
        break;
      case "sofa":
        solid.add(3, 0.34, 0.9, p.tx + 1.5, 0.06, z, P.sofa);
        solid.add(3, 0.5, 0.22, p.tx + 1.5, 0.4, p.ty + 0.16, P.sofa);
        solid.add(0.2, 0.28, 0.9, p.tx + 0.1, 0.4, z, P.sofa);
        solid.add(0.2, 0.28, 0.9, p.tx + 2.9, 0.4, z, P.sofa);
        solid.add(1.24, 0.1, 0.6, p.tx + 0.85, 0.4, z + 0.1, P.cushion);
        solid.add(1.24, 0.1, 0.6, p.tx + 2.15, 0.4, z + 0.1, P.cushion);
        break;
      case "table":
        solid.add(4, 0.07, 1.16, p.tx + 2, DESK_TOP - 0.07, z, P.desk);
        solid.add(3.9, 0.05, 1.06, p.tx + 2, DESK_TOP - 0.12, z, P.deskEdge);
        solid.add(0.5, DESK_TOP - 0.12, 0.5, p.tx + 0.8, 0, z, P.metalDark);
        solid.add(0.5, DESK_TOP - 0.12, 0.5, p.tx + 3.2, 0, z, P.metalDark);
        break;
      case "board": {
        const w = Math.max(3, Math.min(14, layout.cols - 8));
        const bz = wallFace + 0.03;
        solid.add(w + 0.16, 0.92, 0.05, p.tx + w / 2, 0.42, bz, P.metalDark);
        solid.add(w, 0.76, 0.06, p.tx + w / 2, 0.5, bz + 0.005, P.paper);
        board = { x: p.tx + w / 2, y: 0.88, z: bz + 0.04, w, h: 0.76 };
        break;
      }
      case "lamp": {
        const lz = wallFace + 0.08;
        solid.add(0.56, 0.76, 0.16, x, 0.52, lz, P.monitor);
        const light = new Mesh(geometry, lampMaterial);
        light.scale.set(0.36, 0.56, 0.05);
        light.position.set(x, 0.9, lz + 0.09);
        group.add(light);
        break;
      }
    }
  }

  const solidMaterial = new MeshStandardMaterial({ roughness: 0.9, metalness: 0, flatShading: true });
  const glassMaterial = new MeshStandardMaterial({ roughness: 0.1, metalness: 0, transparent: true, opacity: 0.3, depthWrite: false });
  owned.push(solidMaterial, glassMaterial);
  const solidMesh = solid.build(geometry, solidMaterial);
  solidMesh.castShadow = true;
  solidMesh.receiveShadow = true;
  const glassMesh = glass.build(geometry, glassMaterial);
  glassMesh.renderOrder = 1;
  group.add(solidMesh, glassMesh);

  return {
    group,
    board,
    boxes: solid.count + glass.count,
    setMonitor(actorId, lit) {
      const m = monitors.get(actorId);
      if (!m) return;
      const color = lit === "agent" ? P.monitorAgent : lit === "human" ? P.monitorOn : P.monitorOff;
      m.color.setHex(color);
      m.emissive.setHex(lit === "off" ? 0x000000 : color);
      m.emissiveIntensity = lit === "off" ? 0 : 0.85;
    },
    setLamp(status) {
      const color = status === "success" ? P.ok : status === "failure" ? P.bad : status === "running" || status === "queued" ? P.warn : P.unknown;
      lampMaterial.color.setHex(color);
      lampMaterial.emissive.setHex(color);
    },
    setLampLevel(level) {
      lampMaterial.emissiveIntensity = 0.15 + 0.85 * level;
    },
    dispose() {
      for (const o of owned) o.dispose();
      solidMesh.dispose();
      glassMesh.dispose();
      group.removeFromParent();
    },
  };
}

/** Which actor an object in the scene belongs to, if any. Set by the renderer. */
export function actorOf(object: Object3D | null): string | undefined {
  for (let o = object; o; o = o.parent) {
    const id = o.userData["actorId"];
    if (typeof id === "string") return id;
  }
  return undefined;
}

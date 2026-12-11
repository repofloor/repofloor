/**
 * The way from one tile to another without walking through a wall.
 *
 * A breadth-first search over the floor plan's own grid. In the flat office a
 * straight line was good enough; in 3D it takes people through glass. Furniture is
 * not in the grid, so a path can still cross a desk — that belongs to the pathing
 * issue (#5), which should replace this rather than sit beside it.
 */

import { isWalkable, type Layout } from "@repofloor/engine/layout";
import type { Tile } from "@repofloor/engine/seating";

const STEPS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;

/** The corners to walk through, ending at `to`. Just `[to]` when there is no way. */
export function findPath(layout: Layout, from: Tile, to: Tile): Tile[] {
  if (from.tx === to.tx && from.ty === to.ty) return [];
  if (!isWalkable(layout, from.tx, from.ty) || !isWalkable(layout, to.tx, to.ty)) return [to];

  const index = (t: Tile): number => t.ty * layout.cols + t.tx;
  const previous = new Map<number, number>([[index(from), -1]]);
  const queue: Tile[] = [from];
  for (let head = 0; head < queue.length; head++) {
    const at = queue[head]!;
    if (at.tx === to.tx && at.ty === to.ty) break;
    for (const [dx, dy] of STEPS) {
      const next = { tx: at.tx + dx, ty: at.ty + dy };
      if (!isWalkable(layout, next.tx, next.ty) || previous.has(index(next))) continue;
      previous.set(index(next), index(at));
      queue.push(next);
    }
  }
  if (!previous.has(index(to))) return [to];

  const tiles: Tile[] = [];
  for (let i = index(to); i !== -1; i = previous.get(i)!) {
    tiles.push({ tx: i % layout.cols, ty: Math.floor(i / layout.cols) });
  }
  tiles.reverse();

  // Keep only the corners: a walker heading for the next tile in a straight run
  // would otherwise stop and start at every one.
  const corners: Tile[] = [];
  for (let i = 1; i < tiles.length; i++) {
    const a = tiles[i - 1]!;
    const b = tiles[i]!;
    const c = tiles[i + 1];
    if (!c || (b.tx - a.tx) * (c.ty - b.ty) !== (b.ty - a.ty) * (c.tx - b.tx)) corners.push(b);
  }
  return corners;
}

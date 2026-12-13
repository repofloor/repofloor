/**
 * The numbers behind the merge confetti, apart from the renderer so they can be tested.
 * All lengths are in tiles; a character is 1.5 tall.
 */

export const CONFETTI_COLORS = [0xf87171, 0xfbbf24, 0x4ade80, 0x60a5fa, 0xc084fc, 0xf472b6];
export const CONFETTI_PIECES = 90;
/** Seconds a piece lasts, and how many of them at the end it spends fading out. */
export const CONFETTI_LIFE = 3.2;
export const CONFETTI_FADE = 0.8;

/**
 * How wide a piece is drawn, given how many tiles tall the view is.
 *
 * Like a name label, a piece keeps its size on screen while the camera zooms, within
 * limits: at the whole-floor view a piece sized for the room is a single pixel, and a
 * celebration nobody can see is not one. About 1.4% of the view's height, never
 * smaller than a hand and never bigger than a head.
 */
export function confettiSize(viewHeight: number): number {
  return Math.max(0.12, Math.min(0.5, viewHeight * 0.014));
}

export interface Piece {
  /** Tiles per second. */
  vx: number;
  vy: number;
  vz: number;
  life: number;
}

/** One piece leaving the burst: up and outward. `random` returns [0, 1). */
export function launch(random: () => number): Piece {
  const angle = random() * Math.PI * 2;
  const out = 0.8 + random() * 2.4;
  return { vx: Math.cos(angle) * out, vy: 4 + random() * 3.5, vz: Math.sin(angle) * out, life: CONFETTI_LIFE * (0.85 + random() * 0.15) };
}

/**
 * Advance a piece by `dt` seconds at height `y`; returns its new height. Paper, not a
 * pebble: it is thrown up fast, then drag takes over and it flutters down, and it
 * lies where it lands until it has faded instead of vanishing at the floor.
 */
export function fall(piece: Piece, y: number, dt: number): number {
  piece.life -= dt;
  if (y <= 0) {
    piece.vx = piece.vy = piece.vz = 0;
    return 0;
  }
  const drag = Math.exp(-1.6 * dt);
  piece.vx *= drag;
  piece.vz *= drag;
  piece.vy = Math.max(-2.2, (piece.vy - 9 * dt) * (piece.vy > 0 ? drag : 1));
  return Math.max(0, y + piece.vy * dt);
}

/** 0..1: solid for most of a piece's life, fading over the last `CONFETTI_FADE` seconds. */
export function opacityOf(piece: Piece): number {
  return Math.max(0, Math.min(1, piece.life / CONFETTI_FADE));
}

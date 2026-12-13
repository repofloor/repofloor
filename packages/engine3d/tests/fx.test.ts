import { test } from "node:test";
import assert from "node:assert/strict";
import { CONFETTI_FADE, CONFETTI_LIFE, confettiSize, fall, launch, opacityOf } from "../src/fx.ts";

test("a piece of confetti stays visible at the whole-floor view and sane up close", () => {
  assert.equal(confettiSize(4), 0.12, "up close it is not smaller than a hand");
  assert.ok(confettiSize(26) > 0.3, "with the whole floor in view it grows with the view");
  assert.equal(confettiSize(200), 0.5, "and it never outgrows a head");
});

test("confetti goes up, comes down, lies on the floor, then fades", () => {
  let seed = 1;
  const random = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let n = 0; n < 50; n++) {
    const piece = launch(random);
    assert.ok(piece.vy > 0 && piece.life <= CONFETTI_LIFE);
    let y = 1.9;
    let top = y;
    let landedAt: number | undefined;
    for (let t = 0; piece.life > 0; t += 1 / 60) {
      y = fall(piece, y, 1 / 60);
      top = Math.max(top, y);
      assert.ok(y >= 0, "never under the floor");
      if (y === 0 && landedAt === undefined) landedAt = t;
    }
    assert.ok(top > 2.4, "it rises above the head it burst over");
    assert.ok(landedAt !== undefined && landedAt > 1, "it takes over a second to come down");
    assert.equal(opacityOf(piece), 0);
  }
  assert.equal(opacityOf({ vx: 0, vy: 0, vz: 0, life: CONFETTI_FADE * 2 }), 1);
  assert.equal(opacityOf({ vx: 0, vy: 0, vz: 0, life: CONFETTI_FADE / 2 }), 0.5);
});

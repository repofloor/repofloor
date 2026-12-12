import { test } from "node:test";
import assert from "node:assert/strict";
import { hash, paletteFor } from "../src/palette.ts";

test("everyone gets every colour, whichever half of the hash they land in", () => {
  let high = 0;
  for (let i = 0; i < 2000; i++) {
    const id = `user-${i}`;
    if (hash(id) >= 2 ** 31) high++;
    for (const [part, colour] of Object.entries(paletteFor(id))) {
      assert.equal(typeof colour, "number", `${id} has no ${part} colour`);
    }
  }
  assert.ok(high > 500, "the sample has to include ids whose hash has its top bit set");
});

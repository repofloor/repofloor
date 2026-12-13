import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_ZOOM, MIN_ZOOM, ZOOM_IN, ZOOM_OUT, steppedZoom } from "../src/camera.ts";

test("a zoom button steps the camera and stops at the wheel's limits", () => {
  assert.equal(steppedZoom(1, ZOOM_IN), 1.25);
  assert.equal(steppedZoom(1, ZOOM_OUT), 0.8);
  assert.ok(Math.abs(steppedZoom(steppedZoom(1, ZOOM_IN), ZOOM_OUT) - 1) < 1e-9, "in then out is where it started");
  let zoom = 1;
  for (let i = 0; i < 40; i++) zoom = steppedZoom(zoom, ZOOM_IN);
  assert.equal(zoom, MAX_ZOOM);
  for (let i = 0; i < 80; i++) zoom = steppedZoom(zoom, ZOOM_OUT);
  assert.equal(zoom, MIN_ZOOM);
});

/**
 * The pointer path: where it starts, where it ends, and how long it takes.
 * The server tree holds the same math and a test there fails when the two
 * copies differ; this one checks the copy that ships in the image.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeBezierPath } from "../src/pointer-path.js";

describe("computeBezierPath", () => {
  it("ends exactly on the target, with no wait after the last step", () => {
    for (let run = 0; run < 50; run++) {
      const path = computeBezierPath(10, 20, 640, 380);
      const last = path.at(-1)!;

      assert.deepEqual(last, { x: 640, y: 380, delayMs: 0 });
    }
  });

  it("takes between 15 and 29 steps, each a short wait apart", () => {
    for (let run = 0; run < 50; run++) {
      const path = computeBezierPath(0, 0, 500, 300);

      assert.ok(path.length >= 15 && path.length <= 29, `steps: ${path.length}`);
      for (const point of path.slice(0, -1)) {
        assert.ok(point.delayMs >= 1 && point.delayMs <= 10, `delay: ${point.delayMs}`);
      }
    }
  });

  it("stays near the straight line between the two points", () => {
    // The arc bends by at most 30% of the distance and the tremor adds a pixel.
    for (let run = 0; run < 50; run++) {
      for (const point of computeBezierPath(0, 0, 1000, 0)) {
        assert.ok(point.x >= -2 && point.x <= 1002, `x: ${point.x}`);
        assert.ok(Math.abs(point.y) <= 152, `y: ${point.y}`);
      }
    }
  });

  it("jumps straight to a target less than five pixels away", () => {
    assert.deepEqual(computeBezierPath(100, 100, 103, 102), [{ x: 103, y: 102, delayMs: 0 }]);
  });
});

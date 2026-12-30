import { test } from "node:test";
import assert from "node:assert/strict";
import { clickArgs } from "../src/xdotool-click.js";

/** The last two places the cursor goes to; xdotool hangs when they are the same. */
function lastTwo(args: string[]) {
  const moves = args
    .join(" ")
    .split("mousemove ")
    .slice(1)
    .map((m) => m.replace("--sync ", "").split(" ").slice(0, 2).join(","));
  return moves.slice(-2);
}

test("a short path that rounds to one place still moves before it waits", () => {
  const args = clickArgs(
    [
      { x: 90, y: 90 },
      { x: 100.2, y: 99.9 },
      { x: 100, y: 100 },
    ],
    1,
  );
  assert.deepEqual(lastTwo(args), ["99,100", "100,100"]);
});

test("one point, where the cursor may be already, is come to from beside it", () => {
  assert.deepEqual(lastTwo(clickArgs([{ x: 100, y: 100 }], 1)), ["99,100", "100,100"]);
  assert.deepEqual(lastTwo(clickArgs([{ x: 0, y: 100 }], 1)), ["1,100", "0,100"]);
});

test("a path that moves is left as it is, and only its last move waits", () => {
  const path = [
    { x: 10, y: 10 },
    { x: 20, y: 20 },
  ];
  assert.deepEqual(
    clickArgs(path, 2, ["ctrl", "shift"]).join(" "),
    "keydown ctrl keydown shift mousemove 10 10 mousemove --sync 20 20 click 2 keyup shift keyup ctrl",
  );
});

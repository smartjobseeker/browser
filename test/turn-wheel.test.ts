/**
 * A page is told how far a wheel scrolled and how far it turned. Chrome says
 * "one notch" for any distance, so only whole notches look like a wheel.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { notchPx } from "../src/human-input.js";
import { boundedWheelSteps, turnWheel, WHEEL_LIMITS } from "../src/browser/pointer.js";

async function turn(steps: { deltaY: number; delayMs: number }[]): Promise<number[]> {
  const sent: { method: string; params: { type: string; x: number; y: number; deltaY: number } }[] =
    [];
  let id = 0;
  const page = { send: (raw: unknown) => void sent.push(JSON.parse(String(raw))) };
  await turnWheel(page, () => ++id, 10, 20, steps);
  for (const { method, params } of sent) {
    assert.equal(method, "Input.dispatchMouseEvent");
    assert.deepEqual([params.type, params.x, params.y], ["mouseWheel", 10, 20]);
  }
  return sent.map(({ params }) => params.deltaY);
}

test("a step of any size becomes whole notches, about as far", async () => {
  const notch = notchPx("linux");
  for (const deltaY of [457.93, -612.4]) {
    const turned = await turn([{ deltaY, delayMs: 0 }]);
    assert.ok(turned.length > 1);
    assert.ok(turned.every((d) => d === Math.sign(deltaY) * notch));
    assert.ok(Math.abs(turned.reduce((a, d) => a + d, 0) - deltaY) <= notch / 2);
  }
});

test("steps that are one notch stay as they are", async () => {
  const notch = notchPx("linux");
  const steps = [notch, notch, -notch].map((deltaY) => ({ deltaY, delayMs: 0 }));
  assert.deepEqual(await turn(steps), [notch, notch, -notch]);
});

test("a step that is no number is dropped, and one of any size is capped", () => {
  const kept = boundedWheelSteps(
    [Infinity, -Infinity, NaN, 1e12, -1e12].map((deltaY) => ({ deltaY, delayMs: 0 })),
  );
  assert.deepEqual(
    kept.map((s) => s.deltaY),
    [WHEEL_LIMITS.stepPx, -WHEEL_LIMITS.stepPx],
  );
});

test("all steps together go no further than the total", () => {
  const steps = Array.from({ length: 1_000_000 }, () => ({ deltaY: 5_000, delayMs: 0 }));
  const kept = boundedWheelSteps(steps);
  assert.equal(
    kept.reduce((a, s) => a + Math.abs(s.deltaY), 0),
    WHEEL_LIMITS.totalPx,
  );
  assert.equal(kept.length, WHEEL_LIMITS.totalPx / 5_000);
});

test("what is no list of steps turns nothing", async () => {
  assert.deepEqual(boundedWheelSteps(null as never), []);
  assert.deepEqual(await turn([{ deltaY: Infinity, delayMs: 0 }]), []);
});

test("a pause that is no number, or too long, is cut back", () => {
  const kept = boundedWheelSteps([
    { deltaY: 120, delayMs: NaN },
    { deltaY: 120, delayMs: 1e9 },
    { deltaY: 120, delayMs: -5 },
  ]);
  assert.deepEqual(
    kept.map((s) => s.delayMs),
    [0, WHEEL_LIMITS.delayMs, 0],
  );
});

test("many tiny steps send no more notches than the limit", async () => {
  const steps = Array.from({ length: 1_000_000 }, () => ({ deltaY: 0.001, delayMs: 0 }));
  assert.ok(boundedWheelSteps(steps).length <= WHEEL_LIMITS.notches);
  const turned = await turn(steps);
  assert.ok(turned.length > 0 && turned.length <= WHEEL_LIMITS.notches);
});

/**
 * A page is told how far a wheel scrolled and how far it turned. Chrome says
 * "one notch" for any distance, so only whole notches look like a wheel.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { notchPx } from "../src/human-input.js";
import { turnWheel } from "../src/browser/pointer.js";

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

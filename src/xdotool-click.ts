/** The arguments of the one xdotool command that moves along a path and clicks. */

export function clickArgs(
  path: { x: number; y: number }[],
  button: number,
  modifiers: string[] = [],
): string[] {
  const points = path.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) }));
  const last = points[points.length - 1];
  if (!last) throw new Error("xdotool click: no point to click at");

  // The click fires where the cursor is. Without --sync, xdotool returns from a
  // move before the X server made it, and the click can land on an earlier point
  // of the path. Only the last move waits; the ones before it paint a trail.
  //
  // --sync waits until the cursor has left the place it was at, so a last move
  // to where it already is waits forever. A short path rounds to that (two
  // checkboxes of one list), and so does one point where the cursor is. Coming
  // from one pixel beside it always moves. Sideways, since two points below the
  // screen both end at its edge.
  const before = points[points.length - 2];
  if (!before || before.x === last.x) {
    points.splice(-1, 0, { x: last.x > 0 ? last.x - 1 : last.x + 1, y: last.y });
  }

  const args = modifiers.flatMap((mod) => ["keydown", mod]);
  for (const point of points) {
    args.push("mousemove");
    if (point === last) args.push("--sync");
    args.push(String(point.x), String(point.y));
  }
  args.push("click", String(button));
  for (const mod of modifiers.slice().reverse()) args.push("keyup", mod);
  return args;
}

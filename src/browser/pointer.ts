/**
 * Moving the mouse, scrolling and clicking.
 */
import WebSocket from "ws";
import http from "http";
import { spawn } from "child_process";
import { computeBezierPath } from "../pointer-path.js";
import { state } from "./state.js";
import { inNotches, notchPx } from "../human-input.js";
import { log, send } from "./log.js";
import { withDirectPageCdp, CDP_PORT } from "./cdp.js";

/**
 * Far more than a page is ever scrolled at once: a step, all steps, a pause,
 * and what is sent for one call: notches, and their pauses together.
 */
export const WHEEL_LIMITS = {
  stepPx: 10_000,
  totalPx: 50_000,
  delayMs: 5_000,
  notches: 500,
  totalDelayMs: 30_000,
};

/**
 * The server's steps as far as this device follows them. They come from the
 * server, which this client does not take at its word: a step that is no
 * number, or one of a size no wheel turns, would become millions of notches,
 * or an endless loop for Infinity. Such a step is dropped, a large one is
 * capped, and what is past the total is left out.
 */
export function boundedWheelSteps(
  steps: { deltaY: number; delayMs: number }[],
): { deltaY: number; delayMs: number }[] {
  if (!Array.isArray(steps)) return [];
  const kept: { deltaY: number; delayMs: number }[] = [];
  let total = 0;
  for (const step of steps) {
    // Each step turns at least one notch, however small it is.
    if (kept.length >= WHEEL_LIMITS.notches) break;
    const deltaY = Number(step?.deltaY);
    const delayMs = Number(step?.delayMs);
    if (!Number.isFinite(deltaY)) continue;
    const size = Math.min(Math.abs(deltaY), WHEEL_LIMITS.stepPx, WHEEL_LIMITS.totalPx - total);
    if (size <= 0) break;
    total += size;
    kept.push({
      deltaY: Math.sign(deltaY) * size,
      delayMs: Number.isFinite(delayMs) ? Math.min(Math.max(delayMs, 0), WHEEL_LIMITS.delayMs) : 0,
    });
  }
  return kept;
}

/**
 * Turn the wheel at a point, in whole notches of this system's wheel: a page
 * can tell any other step from a real one, and older servers send steps of
 * any size. The pause after each step stays the one it came with.
 */
export async function turnWheel(
  pageWs: Pick<WebSocket, "send">,
  nextId: () => number,
  x: number,
  y: number,
  steps: { deltaY: number; delayMs: number }[],
): Promise<void> {
  const notches = inNotches(boundedWheelSteps(steps), notchPx("linux")).slice(
    0,
    WHEEL_LIMITS.notches,
  );
  let paused = 0;
  for (const { deltaY, delayMs } of notches) {
    pageWs.send(
      JSON.stringify({
        id: nextId(),
        method: "Input.dispatchMouseEvent",
        params: { type: "mouseWheel", x, y, deltaX: 0, deltaY },
      }),
    );
    const pause = Math.min(delayMs, WHEEL_LIMITS.totalDelayMs - paused);
    if (pause > 0) {
      paused += pause;
      await new Promise((r) => setTimeout(r, pause));
    }
  }
}

export async function handleScrollWheel(
  mouseX: number,
  mouseY: number,
  steps: { deltaY: number; delayMs: number }[],
): Promise<void> {
  await withDirectPageCdp("scrollWheel", 30_000, async (pageWs, nextId) => {
    pageWs.send(
      JSON.stringify({
        id: nextId(),
        method: "Input.dispatchMouseEvent",
        params: { type: "mouseMoved", x: mouseX, y: mouseY },
      }),
    );

    await turnWheel(pageWs, nextId, mouseX, mouseY, steps);
  });
  log(`Scrolled ${steps.length} steps locally`);
}

export async function handleMouseMove(
  steps: { x: number; y: number; delayMs: number }[],
): Promise<void> {
  await withDirectPageCdp("mouseMove", 30_000, async (pageWs, nextId) => {
    for (const step of steps) {
      pageWs.send(
        JSON.stringify({
          id: nextId(),
          method: "Input.dispatchMouseEvent",
          params: { type: "mouseMoved", x: step.x, y: step.y },
        }),
      );
      if (step.delayMs > 0) {
        await new Promise((r) => setTimeout(r, step.delayMs));
      }
    }
  });
  if (steps.length > 0) {
    const end = steps[steps.length - 1];
    state.lastCursorPos = { x: end.x, y: end.y };
  }
  log(`Moved mouse locally (${steps.length} points)`);
}

function quadToBox(quad: number[]): { x: number; y: number; width: number; height: number } {
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
}

const MODIFIER_MAP: Record<string, { key: string; code: string; keyCode: number; bit: number }> = {
  Control: { key: "Control", code: "ControlLeft", keyCode: 17, bit: 2 },
  Shift: { key: "Shift", code: "ShiftLeft", keyCode: 16, bit: 8 },
  Alt: { key: "Alt", code: "AltLeft", keyCode: 18, bit: 1 },
  Meta: { key: "Meta", code: "MetaLeft", keyCode: 91, bit: 4 },
};

// Modifier names → xdotool key names (different vocabulary from CDP's MODIFIER_MAP).
const XDOTOOL_MODIFIER_MAP: Record<string, string> = {
  Control: "ctrl",
  Shift: "shift",
  Alt: "alt",
  Meta: "super",
};

// xdotool button numbers: 1=left, 2=middle, 3=right.
const XDOTOOL_BUTTON_MAP: Record<"left" | "middle" | "right", number> = {
  left: 1,
  middle: 2,
  right: 3,
};

/**
 * Translate page (CSS-pixel, viewport-relative) coordinates to absolute
 * screen coordinates of the Chrome window. Used to point xdotool at the
 * right pixel.
 *
 * The Chrome window contains the browser chrome (toolbar + tabs) above
 * the page viewport; chromeBarHeight = window.height − viewport.height
 * accounts for that. Inside the docker tunnel, the Chrome window runs
 * full-screen on a virtual Xvfb display with devicePixelRatio=1, so CSS
 * pixels and screen pixels are 1:1.
 *
 * `viewportHeightCss` MUST be `window.innerHeight`, not
 * `Page.getLayoutMetrics().cssLayoutViewport.clientHeight`. The two differ by
 * exactly the horizontal scrollbar: `clientHeight` excludes it, the window
 * height obviously does not, so on any page wide enough to scroll sideways the
 * subtraction credits the scrollbar to the toolbar and every click lands that
 * far BELOW its target. Measured on Chrome 149 under Xvfb — same window, one
 * page with a horizontal scrollbar and one without:
 *
 *   no scrollbar          bounds 1050  clientHeight 963  innerHeight 963  → 87 / 87
 *   horizontal scrollbar  bounds 1050  clientHeight 948  innerHeight 963  → 102 / 87
 *
 * 15px, intermittent by whether the page happens to scroll sideways at that
 * moment, and always downward. That is the "filter click lands one row low"
 * symptom in `planning/SEARCH-FORM-FILTER-INTEGRITY.md`, which cost a run a
 * silently wrong location filter and still reported success.
 */
function pageToScreen(
  pageX: number,
  pageY: number,
  win: { left: number; top: number; height: number },
  viewportHeightCss: number,
): { x: number; y: number } {
  const chromeBarHeight = win.height - viewportHeightCss;
  return {
    x: Math.round(win.left + pageX),
    y: Math.round(win.top + chromeBarHeight + pageY),
  };
}

/**
 * Perform an OS-level click via xdotool: real X11 mouse events that move
 * the OS keyboard focus to whatever the cursor lands on. Unlike CDP
 * Input.dispatchMouseEvent, this updates the browser window's OS focus —
 * essential before xdotool typing, which sends keystrokes to whatever the
 * OS thinks is focused (otherwise typing leaks into the omnibox after a
 * page navigation). Linux-only; called from the docker container which
 * always has xdotool + Xvfb available.
 *
 * Movement follows a Bézier path with subtle tremor. All
 * mouse events plus modifier keydowns/keyups are issued in a single
 * xdotool invocation to avoid per-step process-spawn overhead.
 */
function clickViaXdotool(
  path: { x: number; y: number }[],
  button: "left" | "middle" | "right",
  modifiers: string[] = [],
): Promise<void> {
  const buttonNum = XDOTOOL_BUTTON_MAP[button];
  const xdotoolMods = modifiers
    .map((m) => XDOTOOL_MODIFIER_MAP[m])
    .filter((m): m is string => Boolean(m));

  // The trailing `click` fires at the cursor's current position. Without
  // --sync, xdotool returns from each mousemove before the X server has
  // actually moved the cursor, so the click can land on an earlier point
  // in the path. We --sync only the final move (the cheap fast intermediate
  // moves stay async — they just paint a trail).
  const args: string[] = [];
  for (const mod of xdotoolMods) args.push("keydown", mod);
  for (let i = 0; i < path.length; i++) {
    const p = path[i];
    const isLast = i === path.length - 1;
    if (isLast) args.push("mousemove", "--sync");
    else args.push("mousemove");
    args.push(String(Math.round(p.x)), String(Math.round(p.y)));
  }
  args.push("click", String(buttonNum));
  for (const mod of xdotoolMods.slice().reverse()) args.push("keyup", mod);

  return new Promise((resolve, reject) => {
    const proc = spawn("xdotool", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`xdotool click exit ${code}: ${stderr.trim()}`));
    });
  });
}

export async function handleClickElement(
  requestId: string,
  selector: string,
  timeout: number,
  modifiers?: string[],
  button: "left" | "middle" | "right" = "left",
): Promise<void> {
  // Snapshot page targets before click to detect new tabs
  let targetsBefore: string[] = [];
  try {
    const targets: { id: string; type: string }[] = await new Promise((resolve) => {
      const req = http.get(`http://127.0.0.1:${CDP_PORT}/json`, (res) => {
        let data = "";
        res.on("data", (chunk: string) => (data += chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            resolve([]);
          }
        });
      });
      req.on("error", () => resolve([]));
      req.setTimeout(1000, () => {
        req.destroy();
        resolve([]);
      });
    });
    targetsBefore = targets.filter((t) => t.type === "page").map((t) => t.id);
  } catch {
    /* ignore */
  }

  await withDirectPageCdp("clickElement", timeout + 5000, async (pageWs, nextId) => {
    const cdpCall = <T = Record<string, unknown>>(
      method: string,
      params: Record<string, unknown> = {},
    ): Promise<T> => {
      return new Promise((resolve, reject) => {
        const id = nextId();
        const timer = setTimeout(() => {
          pageWs.removeListener("message", onMsg);
          reject(new Error(`${method} timeout`));
        }, timeout);

        const onMsg = (raw: WebSocket.RawData) => {
          try {
            const msg = JSON.parse(raw.toString());
            if (msg.id === id) {
              clearTimeout(timer);
              pageWs.removeListener("message", onMsg);
              if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
              else resolve((msg.result || {}) as T);
            }
          } catch (err) {
            log(
              `clickElement cdpCall parse error: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        };

        pageWs.on("message", onMsg);
        pageWs.send(JSON.stringify({ id, method, params }));
      });
    };

    const { root } = await cdpCall<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 0 });
    const { nodeId } = await cdpCall<{ nodeId: number }>("DOM.querySelector", {
      nodeId: root.nodeId,
      selector,
    });
    if (!nodeId) throw new Error(`Element not found: ${selector}`);

    await cdpCall("DOM.scrollIntoViewIfNeeded", { nodeId });
    await new Promise((r) => setTimeout(r, 100));

    const { model } = await cdpCall<{ model: { content: number[] } }>("DOM.getBoxModel", {
      nodeId,
    });
    if (!model?.content || model.content.length < 8) {
      throw new Error(`Cannot get bounding box for: ${selector}`);
    }
    const box = quadToBox(model.content);

    const paddingX = box.width * 0.1;
    const paddingY = box.height * 0.1;
    const targetX = box.x + paddingX + Math.random() * (box.width - 2 * paddingX);
    const targetY = box.y + paddingY + Math.random() * (box.height - 2 * paddingY);

    // Start the bezier from the cursor's real last position so the path
    // chains continuously between actions, as a pointer does in a person's
    // hand. Fall back to a random viewport point only on the first action
    // of a session, when we don't yet know where the cursor sits.
    const fromX = state.lastCursorPos?.x ?? 1280 * (0.2 + Math.random() * 0.6);
    const fromY = state.lastCursorPos?.y ?? 800 * (0.2 + Math.random() * 0.6);
    const pagePath = computeBezierPath(fromX, fromY, targetX, targetY);
    // Record eagerly: even if the click below throws, the cursor still
    // moved during the bezier path, so the next action should chain from
    // here rather than re-teleport.
    state.lastCursorPos = { x: targetX, y: targetY };

    // Arm a one-shot click listener on the target element in an isolated
    // world. Resolves when the real DOM click event lands — direct positive
    // signal that the OS mouse event reached the right element. Isolated
    // world keeps the listener and its globals apart from the page's own
    // scripts; the click event is a real input event (isTrusted=true),
    // since it originates from xdotool's X11 input.
    let listenerCtxId: number | null = null;
    try {
      const { frameTree } = await cdpCall<{ frameTree: { frame: { id: string } } }>(
        "Page.getFrameTree",
        {},
      );
      const { executionContextId } = await cdpCall<{ executionContextId: number }>(
        "Page.createIsolatedWorld",
        { frameId: frameTree.frame.id, worldName: "sjs-click-monitor" },
      );
      const { object } = await cdpCall<{ object: { objectId?: string } }>("DOM.resolveNode", {
        nodeId,
        executionContextId,
      });
      if (object.objectId) {
        await cdpCall("Runtime.callFunctionOn", {
          objectId: object.objectId,
          functionDeclaration: `function() {
            const el = this;
            globalThis.__sjsClickPromise = new Promise((resolve) => {
              const onClick = (e) => resolve(e.type);
              el.addEventListener('click', onClick, { once: true, capture: true });
              el.addEventListener('auxclick', onClick, { once: true, capture: true });
              addEventListener('pagehide', () => resolve('pagehide'), { once: true });
            });
          }`,
          returnByValue: true,
        });
        listenerCtxId = executionContextId;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`Click listener arm failed (${msg}), proceeding without confirmation`);
    }

    // Linux: route the click through xdotool so the browser window
    // receives a real OS-level mouse event. CDP Input.dispatchMouseEvent
    // only updates the renderer; OS keyboard focus stays wherever it was
    // (often the omnibox after a navigation), and the subsequent xdotool
    // typing then leaks into the address bar. See run 555.
    let clickPerformed = false;
    if (process.platform === "linux") {
      try {
        const { bounds } = await cdpCall<{
          bounds: { left?: number; top?: number; width: number; height: number };
        }>("Browser.getWindowForTarget", {});
        const viewport = await cdpCall<{
          result: { value: { innerHeight: number } };
        }>("Runtime.evaluate", {
          expression: "({ innerHeight: window.innerHeight })",
          returnByValue: true,
        });

        const win = {
          left: bounds.left ?? 0,
          top: bounds.top ?? 0,
          height: bounds.height,
        };
        const viewportH = viewport.result.value.innerHeight;

        const screenPath = pagePath.map((p) => pageToScreen(p.x, p.y, win, viewportH));

        await clickViaXdotool(screenPath, button, modifiers ?? []);
        clickPerformed = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`xdotool click failed (${msg}), falling back to CDP`);
      }
    }

    // CDP fallback (non-Linux, or xdotool failure). DOM focus updates but
    // OS keyboard focus may stay on the omnibox — see comment above.
    if (!clickPerformed) {
      for (const point of pagePath) {
        pageWs.send(
          JSON.stringify({
            id: nextId(),
            method: "Input.dispatchMouseEvent",
            params: { type: "mouseMoved", x: point.x, y: point.y },
          }),
        );
        if (point.delayMs > 0) {
          await new Promise((r) => setTimeout(r, point.delayMs));
        }
      }

      await new Promise((r) => setTimeout(r, 50 + Math.random() * 100));

      const modifierBitmask = (modifiers || []).reduce((mask, mod) => {
        const info = MODIFIER_MAP[mod];
        if (info) {
          pageWs.send(
            JSON.stringify({
              id: nextId(),
              method: "Input.dispatchKeyEvent",
              params: {
                type: "rawKeyDown",
                key: info.key,
                code: info.code,
                windowsVirtualKeyCode: info.keyCode,
                modifiers: mask | info.bit,
              },
            }),
          );
          return mask | info.bit;
        }
        return mask;
      }, 0);

      pageWs.send(
        JSON.stringify({
          id: nextId(),
          method: "Input.dispatchMouseEvent",
          params: {
            type: "mousePressed",
            x: targetX,
            y: targetY,
            button,
            clickCount: 1,
            modifiers: modifierBitmask,
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 30 + Math.random() * 50));
      pageWs.send(
        JSON.stringify({
          id: nextId(),
          method: "Input.dispatchMouseEvent",
          params: {
            type: "mouseReleased",
            x: targetX,
            y: targetY,
            button,
            clickCount: 1,
            modifiers: modifierBitmask,
          },
        }),
      );

      for (const mod of (modifiers || []).slice().reverse()) {
        const info = MODIFIER_MAP[mod];
        if (info) {
          pageWs.send(
            JSON.stringify({
              id: nextId(),
              method: "Input.dispatchKeyEvent",
              params: {
                type: "keyUp",
                key: info.key,
                code: info.code,
                windowsVirtualKeyCode: info.keyCode,
              },
            }),
          );
        }
      }
    }

    // Await the click listener armed earlier — this is the direct positive
    // signal that the OS click reached the right element. If the listener
    // times out, the click missed (wrong target, occluded, off-screen). If
    // the JS context was destroyed, the page navigated — also success.
    if (listenerCtxId !== null) {
      try {
        const result = await cdpCall<{ result: { value: string } }>("Runtime.callFunctionOn", {
          executionContextId: listenerCtxId,
          functionDeclaration: `function() {
              return Promise.race([
                globalThis.__sjsClickPromise || Promise.resolve('not-armed'),
                new Promise((r) => setTimeout(() => r('event-timeout'), 3000)),
              ]);
            }`,
          awaitPromise: true,
          returnByValue: true,
        });
        const outcome = String(result.result?.value ?? "unknown");
        if (outcome === "event-timeout") {
          throw new Error(
            `Click on "${selector}" did not produce a DOM click event within 3s — likely missed the target`,
          );
        }
        log(`Click confirmed on ${selector} (${outcome})`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Execution context destroyed = page navigated = click landed.
        if (/context|destroyed|Cannot find/i.test(msg) && !msg.includes("did not produce")) {
          log(`Click on ${selector} caused navigation (context destroyed)`);
        } else {
          throw err;
        }
      }
    }
  });

  // Check if a new tab appeared after the click
  let newTabOpened = false;
  if (targetsBefore.length > 0) {
    await new Promise((r) => setTimeout(r, 300));
    try {
      const targets: { id: string; type: string }[] = await new Promise((resolve) => {
        const req = http.get(`http://127.0.0.1:${CDP_PORT}/json`, (res) => {
          let data = "";
          res.on("data", (chunk: string) => (data += chunk));
          res.on("end", () => {
            try {
              resolve(JSON.parse(data));
            } catch {
              resolve([]);
            }
          });
        });
        req.on("error", () => resolve([]));
        req.setTimeout(1000, () => {
          req.destroy();
          resolve([]);
        });
      });
      const pagesAfter = targets.filter((t) => t.type === "page").map((t) => t.id);
      newTabOpened = pagesAfter.some((id) => !targetsBefore.includes(id));
    } catch {
      /* ignore */
    }
  }

  send({ type: "clickElementResponse", requestId, success: true, newTabOpened });
  log(
    `Clicked element locally: ${selector}${modifiers?.length ? ` [${modifiers.join("+")}]` : ""}${newTabOpened ? " (new tab opened)" : ""}`,
  );
}

/**
 * Click at viewport-relative CSS-pixel coordinates. The cloud-side already
 * has a Playwright element handle and computed the target box — we just
 * translate page→screen coords and drive xdotool. No DOM.querySelector,
 * no DOM.getBoxModel, no risk of stale-selector misses on shadow DOM,
 * iframes, or dynamic IDs.
 *
 * Linux-only: xdotool is required. The whole point of this entrypoint is
 * to move OS keyboard focus so subsequent xdotool typing doesn't leak into
 * the omnibox; a CDP fallback would defeat that purpose, so we error out
 * instead and let the caller decide how to recover.
 */
export async function handleClickAt(
  requestId: string,
  pageX: number,
  pageY: number,
  timeout: number,
  modifiers?: string[],
  button: "left" | "middle" | "right" = "left",
): Promise<void> {
  if (process.platform !== "linux") {
    throw new Error("clickAt requires Linux/xdotool (NAS mode is Linux-only)");
  }

  await withDirectPageCdp("clickAt", timeout + 5000, async (pageWs, nextId) => {
    const cdpCall = <T = Record<string, unknown>>(
      method: string,
      params: Record<string, unknown> = {},
    ): Promise<T> => {
      return new Promise((resolve, reject) => {
        const id = nextId();
        const timer = setTimeout(() => {
          pageWs.removeListener("message", onMsg);
          reject(new Error(`${method} timeout`));
        }, timeout);

        const onMsg = (raw: WebSocket.RawData) => {
          try {
            const msg = JSON.parse(raw.toString());
            if (msg.id === id) {
              clearTimeout(timer);
              pageWs.removeListener("message", onMsg);
              if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
              else resolve((msg.result || {}) as T);
            }
          } catch (err) {
            log(`clickAt cdpCall parse error: ${err instanceof Error ? err.message : String(err)}`);
          }
        };

        pageWs.on("message", onMsg);
        pageWs.send(JSON.stringify({ id, method, params }));
      });
    };

    const { bounds } = await cdpCall<{
      bounds: { left?: number; top?: number; width: number; height: number };
    }>("Browser.getWindowForTarget", {});
    const viewport = await cdpCall<{
      result: { value: { innerHeight: number; innerWidth: number } };
    }>("Runtime.evaluate", {
      expression: "({ innerHeight: window.innerHeight, innerWidth: window.innerWidth })",
      returnByValue: true,
    });

    const win = {
      left: bounds.left ?? 0,
      top: bounds.top ?? 0,
      height: bounds.height,
    };
    const viewportH = viewport.result.value.innerHeight;
    const viewportW = viewport.result.value.innerWidth;

    // Bezier path from the cursor's real last position so the path chains
    // between actions; fall back to a random in-viewport point only on the
    // first action of a session. The "from" is page-relative (pre-translation)
    // so the curve is computed in the same coord space as the target. See
    // handleClickElement for the full rationale.
    const fromX = state.lastCursorPos?.x ?? viewportW * (0.2 + Math.random() * 0.6);
    const fromY = state.lastCursorPos?.y ?? viewportH * (0.2 + Math.random() * 0.6);
    const pagePath = computeBezierPath(fromX, fromY, pageX, pageY);
    state.lastCursorPos = { x: pageX, y: pageY };

    const screenPath = pagePath.map((p) => pageToScreen(p.x, p.y, win, viewportH));

    await clickViaXdotool(screenPath, button, modifiers ?? []);
  });

  send({ type: "clickAtResponse", requestId, success: true });
  log(
    `Clicked at (${Math.round(pageX)}, ${Math.round(pageY)}) via xdotool${modifiers?.length ? ` [${modifiers.join("+")}]` : ""}`,
  );
}

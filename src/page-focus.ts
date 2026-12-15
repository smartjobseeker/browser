/**
 * Whether a page has the keyboard.
 *
 * Text for the server is typed through the system's keyboard, and the system
 * gives it to whatever has the keyboard focus. That is a page's text field
 * when things go as meant. It is the browser's address bar when the focus is
 * there instead: on the tab a browser starts with, or after a few tab keys
 * from any page. Text that lands in the address bar is an address, and an
 * address typed there is opened without cdp-guard.ts ever seeing a command.
 * Tried against Chrome 149 (2026-12-06): a typed `file:` address opened the
 * file, and the page showed it.
 *
 * So before anything is typed through the system:
 *
 * - the text has to be text. A tab, an escape or any other control character
 *   is a key, and the tab key is what walks the focus out of a page
 *   (`isPlainText`);
 * - a page has to hold the keyboard focus, asked of the pages themselves over
 *   this client's own connection (`somePageHasKeyboardFocus`). The question
 *   runs in a world of its own inside the page, where a script the server put
 *   in the page cannot answer for it. While the address bar has the keyboard,
 *   every page says no (tried, also with a page whose own script claims the
 *   focus). Focus emulation would make a page say yes regardless, and the
 *   automation library asks for it on every page, so cdp-guard.ts does not
 *   pass that command on.
 *
 * When either says no, the text goes through the browser instead, which
 * delivers keys to a page and to nothing else.
 *
 * Not this file's job: the system's file dialog. On a display without a
 * window manager a page goes on saying it has the focus while that dialog is
 * open, so device-rules.ts keeps the dialog from opening at all.
 *
 * MIRROR: the desktop repo carries the same file (src/main/page-focus.ts) and
 * the same cases (src/main/__tests__/page-focus.test.ts). A change here
 * belongs there too.
 */

import { randomUUID } from "node:crypto";
import http from "node:http";
import WebSocket from "ws";

/**
 * The start of the name of the world the question is asked in. A world is
 * shared by name with every other connection to the page, the server's
 * included, so a fixed name let the server put a script in it beforehand
 * that answers yes (tried on Chrome 158, 2026-12-15). Each question gets a
 * world of a new name, and cdp-guard.ts refuses a world under this prefix.
 * The server is told a new world was made, and could in principle reach it
 * before the question does; it would need a command through the tunnel to
 * arrive before the next one this client sends to its own browser.
 */
export const DEVICE_WORLD_PREFIX = "sjs-device";

/** Control characters: keys, not text. Enter comes from its own request, never from the text. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;

/** True when `text` holds nothing but characters to type. */
export function isPlainText(text: string): boolean {
  return !CONTROL_CHARACTER.test(text);
}

interface PageTarget {
  type?: string;
  webSocketDebuggerUrl?: string;
}

function listPages(cdpPort: number | string, timeoutMs: number): Promise<string[]> {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${cdpPort}/json`, (res) => {
      let data = "";
      res.on("data", (chunk: string) => (data += chunk));
      res.on("end", () => {
        try {
          const targets = JSON.parse(data) as PageTarget[];
          resolve(
            targets
              .filter((t) => t.type === "page" && typeof t.webSocketDebuggerUrl === "string")
              .map((t) => t.webSocketDebuggerUrl as string),
          );
        } catch {
          resolve([]);
        }
      });
    });
    req.on("error", () => resolve([]));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve([]);
    });
  });
}

/** Ask one page, in a world of its own, whether it has the focus. Never rejects. */
function pageHasFocus(pageWsUrl: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const ws = new WebSocket(pageWsUrl);
    let done = false;
    const finish = (answer: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
      resolve(answer);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const send = (id: number, method: string, params: Record<string, unknown>) =>
      ws.send(JSON.stringify({ id, method, params }));

    ws.on("open", () => send(1, "Page.getFrameTree", {}));
    ws.on("message", (raw) => {
      let msg: { id?: number; error?: unknown; result?: Record<string, unknown> };
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (typeof msg.id !== "number") return;
      if (msg.error || !msg.result) return finish(false);
      if (msg.id === 1) {
        const frameId = (msg.result.frameTree as { frame?: { id?: unknown } } | undefined)?.frame
          ?.id;
        if (typeof frameId !== "string") return finish(false);
        send(2, "Page.createIsolatedWorld", {
          frameId,
          worldName: `${DEVICE_WORLD_PREFIX}-${randomUUID()}`,
        });
      } else if (msg.id === 2) {
        const contextId = msg.result.executionContextId;
        if (typeof contextId !== "number") return finish(false);
        send(3, "Runtime.evaluate", {
          expression: "document.hasFocus()",
          contextId,
          returnByValue: true,
        });
      } else if (msg.id === 3) {
        finish((msg.result.result as { value?: unknown } | undefined)?.value === true);
      }
    });
    ws.on("error", () => finish(false));
    ws.on("close", () => finish(false));
  });
}

/**
 * True when one of the browser's pages holds the keyboard focus right now.
 * False when none does, and when the browser cannot be asked in time: then
 * nothing is typed through the system.
 */
export async function somePageHasKeyboardFocus(
  cdpPort: number | string,
  timeoutMs = 2000,
): Promise<boolean> {
  const pages = await listPages(cdpPort, timeoutMs);
  if (pages.length === 0) return false;
  const answers = await Promise.all(pages.map((url) => pageHasFocus(url, timeoutMs)));
  return answers.includes(true);
}

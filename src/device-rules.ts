/**
 * The rules this device keeps in the browser itself.
 *
 * cdp-guard.ts decides which of the server's commands reach the browser. Two
 * things cannot be decided command by command, because none of the server's
 * commands is involved at the moment they happen:
 *
 * - a click on an upload field, or a page script that asks for a file, opens
 *   the system's file dialog. Text typed for the server goes through the
 *   system's keyboard and reaches that dialog, where a typed path would pick
 *   one of this machine's files for the page;
 * - a page saves a download into the browser's own download folder unless
 *   the browser was told otherwise.
 *
 * So the device tells the browser itself, over a connection of its own that
 * the server has no line to:
 *
 * - no file dialog opens for a page: not for an upload field, not for the
 *   file pickers a script can open (`Page.setInterceptFileChooserDialog`);
 * - downloads are refused, in every browser context.
 *
 * Both are the browser's for as long as the connection that set them stays
 * open. So this connection lives as long as the browser session, and the
 * client stops typing and clicking through the system when it is gone
 * (`holding`). A tab that will not take the rule is closed.
 *
 * New tabs, the frames of other sites inside them and the tabs a link opens
 * are held by the browser until the rules are in place for them
 * (`waitForDebuggerOnStart`). The commands for one go out together, in
 * order, the release last, and no answer is waited for: a tab on hold may
 * not answer until it runs. The server's own hold on a new tab is separate
 * and stays what it was, because the browser starts a tab only when everyone
 * holding it has let go.
 *
 * Tried against Chrome 149 (2026-12-06):
 *
 * - the dialog stays shut when the server switches its own copy of the
 *   setting off, or switches the page family off for itself;
 * - the setting does nothing until the page family is switched on for the
 *   connection that made it, hence `Page.enable`;
 * - a frame of another site needs the setting itself, hence the attach to
 *   frames;
 * - a download setting is undone when the connection that made it ends, for
 *   everyone. That is why cdp-guard.ts answers the server's download
 *   commands itself and never passes one on.
 *
 * MIRROR: the desktop repo carries the same file (src/main/device-rules.ts)
 * and the same cases (src/main/__tests__/device-rules.test.ts). A change here
 * belongs there too.
 */

import WebSocket from "ws";

export interface DeviceRules {
  /** True while the connection that keeps the rules in the browser is open. */
  readonly holding: boolean;
  /** Give the rules up. For the end of the browser session. */
  close(): void;
}

export interface DeviceRulesOptions {
  log?: (message: string) => void;
  /** The connection ended without `close()`: the rules went with it. */
  onLost?: () => void;
  /** How long the browser gets to take the rules before the start fails. */
  timeoutMs?: number;
}

const HOLD_NEW_TARGETS = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };

/** The browser's error for a command its target has no family for: a worker has no pages. */
const NO_SUCH_COMMAND = -32601;
/** The browser's error for a tab that closed before its command arrived. */
const SESSION_GONE = -32001;

interface Tracked {
  what: string;
  /** A failure before the rules are reported fails the start. */
  required: boolean;
  /** The report that the rules hold waits for this answer. */
  blocksStart: boolean;
  /** A refusal that is no news, by its wording. */
  expected?: RegExp;
  /** The tab this was for: closed when it will not take the rule. */
  targetId?: string;
}

/**
 * Connect to the browser and put the device's rules in place. Resolves once
 * the browser has confirmed them for itself and for every tab already open;
 * rejects when it does not, and the caller then gives the server no line to
 * this browser.
 */
export function openDeviceRules(
  cdpWsUrl: string,
  options: DeviceRulesOptions = {},
): Promise<DeviceRules> {
  const { log = () => {}, onLost, timeoutMs = 5000 } = options;

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(cdpWsUrl);
    let nextId = 1;
    let holding = false;
    let started = false;
    let failed = false;
    let closedHere = false;
    let holdAnswered = false;
    let dialogsKeptShut = 0;

    const tracked = new Map<number, Tracked>();
    /** Browser contexts already told to refuse downloads. */
    const contexts = new Set<string>();

    const rules: DeviceRules = {
      get holding() {
        return holding;
      },
      close() {
        closedHere = true;
        holding = false;
        clearTimeout(timer);
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
      },
    };

    const fail = (reason: string) => {
      if (started || failed) return;
      failed = true;
      clearTimeout(timer);
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
      reject(new Error(reason));
    };

    const timer = setTimeout(
      () => fail("the browser did not confirm the device's rules in time"),
      timeoutMs,
    );

    const send = (
      method: string,
      params: Record<string, unknown>,
      sessionId?: string,
      track?: {
        what: string;
        required?: boolean;
        expected?: RegExp;
        targetId?: string;
        /** False for an answer a tab on hold may not give until it runs. */
        awaitAtStart?: boolean;
      },
    ) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const id = nextId++;
      if (track) {
        tracked.set(id, {
          what: track.what,
          required: track.required ?? false,
          blocksStart: !started && track.awaitAtStart !== false,
          expected: track.expected,
          targetId: track.targetId,
        });
      }
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    };

    const refuseDownloads = (browserContextId?: string) => {
      if (!browserContextId) {
        send("Browser.setDownloadBehavior", { behavior: "deny" }, undefined, {
          what: "refuse downloads",
          required: true,
        });
        return;
      }
      // The browser's first context is the one the command above covers,
      // and it does not take that context by its id: the id of a tab's
      // context is tried, and "not found" means it was the first one (or
      // one that is gone again).
      send("Browser.setDownloadBehavior", { behavior: "deny", browserContextId }, undefined, {
        what: "refuse downloads in a browser context",
        required: false,
        expected: /find browser context/i,
      });
    };

    const startedIfConfirmed = () => {
      if (started || failed || !holdAnswered) return;
      for (const entry of tracked.values()) if (entry.blocksStart) return;
      started = true;
      holding = true;
      clearTimeout(timer);
      log("[Device rules] In place: no file dialog for a page, no downloads");
      resolve(rules);
    };

    const onAttached = (params: {
      sessionId?: unknown;
      targetInfo?: { browserContextId?: unknown; targetId?: unknown };
    }) => {
      const sessionId = params.sessionId;
      if (typeof sessionId !== "string") return;
      const targetId =
        typeof params.targetInfo?.targetId === "string" ? params.targetInfo.targetId : undefined;

      // A context the server made has its own download setting. Sent before
      // the release below, on the same connection, so it is in place before
      // anything in that context runs.
      const contextId = params.targetInfo?.browserContextId;
      if (typeof contextId === "string" && !contexts.has(contextId)) {
        contexts.add(contextId);
        refuseDownloads(contextId);
      }

      // The setting does nothing without the page family switched on, so
      // both answers count: a tab that refuses either is closed (below).
      send("Page.enable", {}, sessionId, {
        what: "switch the page family on for the device",
        targetId,
        awaitAtStart: false,
      });
      send("Page.setInterceptFileChooserDialog", { enabled: true }, sessionId, {
        what: "keep file dialogs shut",
        targetId,
      });
      // Frames of other sites and workers are targets of their own, found
      // through the tab they belong to.
      send("Target.setAutoAttach", HOLD_NEW_TARGETS, sessionId);
      // Last, and for every target: one that was not on hold ignores it.
      send("Runtime.runIfWaitingForDebugger", {}, sessionId);
    };

    ws.on("open", () => {
      refuseDownloads();
      // Attaches to every tab already open as well, so those get the rules
      // through onAttached before the answer to this command arrives.
      send("Target.setAutoAttach", HOLD_NEW_TARGETS, undefined, {
        what: "hold new tabs for the rules",
        required: true,
      });
    });

    ws.on("message", (raw, isBinary) => {
      if (isBinary) return;
      let msg: {
        id?: unknown;
        method?: unknown;
        params?: Record<string, unknown>;
        error?: { code?: number; message?: string };
      };
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;

      if (typeof msg.id === "number") {
        const entry = tracked.get(msg.id);
        if (!entry) return;
        tracked.delete(msg.id);
        if (entry.what === "hold new tabs for the rules") holdAnswered = true;
        if (msg.error) {
          const why = msg.error.message ?? "no reason given";
          if (entry.required && !started) {
            fail(`the browser would not ${entry.what}: ${why}`);
            return;
          }
          const expected =
            msg.error.code === NO_SUCH_COMMAND ||
            msg.error.code === SESSION_GONE ||
            entry.expected?.test(why) === true;
          if (entry.required || !expected) {
            log(`[Device rules] The browser would not ${entry.what}: ${why}`);
          }
          // Not a worker without pages and not a tab that is gone: a tab
          // the rule is not in place for. It does not stay open.
          if (!expected && entry.targetId) {
            log("[Device rules] Closing the tab that would not take the rule");
            send("Target.closeTarget", { targetId: entry.targetId });
          }
        }
        startedIfConfirmed();
        return;
      }

      if (msg.method === "Target.attachedToTarget" && msg.params) {
        onAttached(msg.params);
      } else if (msg.method === "Page.fileChooserOpened") {
        dialogsKeptShut++;
        log(`[Device rules] Kept a file dialog shut (${dialogsKeptShut} this session)`);
      }
    });

    ws.on("close", () => {
      const wasHolding = holding;
      holding = false;
      clearTimeout(timer);
      if (!started) {
        fail("the browser closed the connection before the device's rules were in place");
        return;
      }
      if (wasHolding && !closedHere) {
        log("[Device rules] ERROR: the connection that keeps the rules in the browser is gone");
        onLost?.();
      }
    });

    ws.on("error", (err) => {
      if (!started) fail(`could not reach the browser for the device's rules: ${err.message}`);
      else log(`[Device rules] Connection error: ${err.message}`);
    });
  });
}

/**
 * What goes back to the server: messages, and the log lines of this device.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { ClientMessage } from "../protocol.js";
import { state } from "./state.js";

// ============================================================================
// Cloud log forwarding
// ============================================================================
// Every `log()` line is also forwarded to the cloud over the WS as a
// `clientLog` message so the run dashboard can interleave cloud + tunnel
// logs. Filter rules: info/warn/error always; debug only when verbose is
// set (server pushes `logConfig` at session start). Best-effort — drops on
// disconnect; local stdout remains the source of truth.

const stepContext = new AsyncLocalStorage<{ stepId: number | undefined }>();

function redactForCloud(message: string): string {
  // Strip query strings from URLs — they often carry tokens or search terms.
  return message.replace(/(https?:\/\/[^\s?]+)\?[^\s]*/g, "$1");
}

function forwardLog(level: "debug" | "info" | "warn" | "error", message: string): void {
  if (level === "debug" && !state.logForwardingVerbose) return;
  if (!state.cloudLogsEnabled || !state.conn) return;
  try {
    state.conn.send({
      type: "clientLog",
      level,
      message: redactForCloud(message),
      ts: Date.now(),
      stepId: stepContext.getStore()?.stepId,
    });
  } catch {
    // Best-effort.
  }
}

export function log(message: string): void {
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`[${ts}] [Tunnel] ${message}`);
  forwardLog("info", message);
}

/**
 * Same as log() locally, but forwards at debug-level instead of info. Used
 * for high-volume operational traces (WS envelope `→ type` / `← type`,
 * heartbeat acks) that flood the run dashboard at info level. Local file
 * keeps them full-fidelity for per-device debugging.
 */
export function logTrace(message: string): void {
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`[${ts}] [Tunnel] ${message}`);
  forwardLog("debug", message);
}

/** Run `fn` inside an ALS context that carries the active stepId for any
 *  log() calls made during command handling. The command's `stepId` field
 *  (if present) is what cloud's `step()` was in at the moment the command
 *  was issued; propagating it back lets cloud+tunnel logs share the same
 *  step subtree in the debug view. */
export function withStep<T>(stepId: number | undefined, fn: () => Promise<T>): Promise<T> {
  return stepContext.run({ stepId }, fn);
}

export function send(msg: ClientMessage): void {
  if (msg.type !== "cdp" && msg.type !== "cdpBinary" && msg.type !== "pong") {
    logTrace(
      `  -> ${msg.type}${msg.type === "sessionError" ? ` (${(msg as { error: string }).error})` : ""}`,
    );
  }
  state.conn?.send(msg);
}

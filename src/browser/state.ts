import { TunnelConnection } from "../tunnel-connection.js";

/** What the parts of the client share about the connection and the session. */
export const state: {
  conn: TunnelConnection | null;
  currentCdpBridge: { close: () => void } | null;
  cdpWsUrl: string | null;
  versionInfo: Record<string, unknown> | null;
  /**
   * Where the cursor sits in viewport CSS pixels after the most recent
   * click/move. Lets bezier paths start from the real last position instead
   * of jumping to a fresh random origin between actions: a pointer keeps
   * its place between a person's clicks. Reset between Chrome sessions,
   * since each new browser window starts the cursor at an unknown
   * OS-cursor location anyway.
   */
  lastCursorPos: { x: number; y: number } | null;
  logForwardingVerbose: boolean;
  // Guards forwardLog so it never sends ahead of the `auth` message. The
  // tunnel server hard-closes any connection whose first frame isn't `auth`
  // (code 4003), so a stray clientLog emitted during setStatus("authenticating")
  // — which fires *between* socket open and the actual auth send — would
  // crash the entire connection. Flipped true in `connect()`'s onAuthOk
  // wiring, reset false in onDisconnect.
  cloudLogsEnabled: boolean;
  /**
   * Set the instant `stopSession` is enqueued, cleared when it actually
   * begins executing. Lets earlier-queued handlers (specifically
   * `handleReleaseCdp`) skip work that's about to be undone.
   */
  pendingStopSession: boolean;
} = {
  conn: null,
  currentCdpBridge: null,
  cdpWsUrl: null,
  versionInfo: null,
  lastCursorPos: null,
  logForwardingVerbose: false,
  cloudLogsEnabled: false,
  pendingStopSession: false,
};

/**
 * Starting and stopping a session: the Chrome profile, and the bridge between Chrome and the server.
 */
import WebSocket from "ws";
import http from "http";
import fs from "fs";
import { createCdpBridge } from "../cdp-bridge.js";
import { stopVncRelay } from "../vnc-relay.js";
import { state } from "./state.js";
import { log, send } from "./log.js";
import { fetchCdpVersion } from "./cdp.js";
import { ensureDeviceRules, deviceRules, deviceRulesUrl } from "./rules-in-browser.js";

// Per-credential Chrome profiles. Chrome's user-data dir is owned by the
// supervisor loop in chrome-common.sh, not by this runtime. We request a
// profile switch by writing the desired dir to DESIRED_PROFILE_FILE; the
// supervisor restarts Chrome on it and echoes the live dir into
// CURRENT_PROFILE_FILE. Keeps each platform account's cookies / remember-me
// state isolated instead of sharing one profile across accounts (which made
// accounts stomp each other's session and triggered "new device" emails).
const SESSION_BASE_DIR = "/data/sessions/chrome-user-data";
const DESIRED_PROFILE_FILE = "/data/sessions/.desired-profile-dir";
const CURRENT_PROFILE_FILE = "/data/sessions/.current-profile-dir";

/**
 * Serializes lifecycle operations (startSession / stopSession / releaseCdp)
 * onto a single promise chain so they can't interleave.
 *
 * At the end of a run the cloud sends `releaseCdp` immediately followed by
 * `stopSession`. Fired concurrently, `stopSession` ran while
 * `handleReleaseCdp` was still waiting for its fresh bridge and found nothing
 * to close; the bridge then opened after the session had stopped, reloaded
 * every page, and stayed attached to the tunnel until the next
 * `startSession`. The desktop client has serialized these since run 688.
 *
 * Errors thrown by enqueued tasks are caught here so one bad handler
 * doesn't break the chain for everything queued after it.
 */
let lifecycleQueue: Promise<void> = Promise.resolve();

export function enqueueLifecycle(label: string, fn: () => Promise<void>): void {
  if (label === "stopSession") state.pendingStopSession = true;
  lifecycleQueue = lifecycleQueue.then(fn).catch((err) => {
    log(`lifecycle error in ${label}: ${err instanceof Error ? err.message : String(err)}`);
  });
}

function profileDirFor(profileId?: number): string {
  return typeof profileId === "number"
    ? `/data/sessions/chrome-profiles/profile-${profileId}`
    : SESSION_BASE_DIR;
}

/**
 * Ensure Chrome is running on this credential's user-data dir before we bridge
 * to it. Chrome's lifecycle lives in chrome-common.sh's supervisor, so we
 * request a switch by writing the desired dir and wait for the supervisor to
 * relaunch onto it (it echoes the live dir into CURRENT_PROFILE_FILE). Waiting
 * for that confirmation is what stops us attaching to the previous account's
 * still-open CDP session during the swap.
 */
async function ensureChromeProfile(profileId?: number): Promise<void> {
  // The supervisor (chrome-common.sh) writes CURRENT_PROFILE_FILE at boot only
  // on images that support per-credential profile switching. If it's absent
  // we're on an older image that pins one user-data dir — skip the switch (and
  // its wait) instead of blocking 30s for a supervisor that never answers.
  // This keeps the auto-updated runtime tarball safe to land before the image
  // is re-pulled.
  if (!fs.existsSync(CURRENT_PROFILE_FILE)) return;

  const target = profileDirFor(profileId);

  const readCurrent = (): string => {
    try {
      return fs.readFileSync(CURRENT_PROFILE_FILE, "utf8").trim();
    } catch {
      return "";
    }
  };

  if (readCurrent() === target) return; // already on the right profile

  log(`Switching Chrome profile dir -> ${target}`);
  fs.mkdirSync("/data/sessions", { recursive: true });
  fs.writeFileSync(DESIRED_PROFILE_FILE, target);

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (readCurrent() === target) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  log(`WARNING: Chrome did not confirm profile switch to ${target} in time — proceeding anyway`);
}

export async function handleStartSession(_config: {
  startUrl?: string;
  headed?: boolean;
  keepMinimized?: boolean;
  profileId?: number;
}): Promise<void> {
  try {
    log("Status: importing");
    state.lastCursorPos = null;

    // Stop any existing CDP bridge
    if (state.currentCdpBridge) {
      log("Closing existing CDP bridge before starting new session");
      state.currentCdpBridge.close();
      state.currentCdpBridge = null;
    }

    // Put Chrome on this credential's own profile dir before connecting, so
    // accounts don't share one cookie jar.
    await ensureChromeProfile(_config.profileId);

    // Chrome is already running in the container — just connect to it
    log("Connecting to Chrome CDP...");
    const info = await fetchCdpVersion();
    state.cdpWsUrl = info.webSocketDebuggerUrl as string;
    state.versionInfo = info;

    // The device's rules first: the server gets no line to a browser that
    // has not taken them.
    await ensureDeviceRules(state.cdpWsUrl);

    // Create CDP bridge
    log("Creating CDP bridge...");
    const sessionBridge = await createCdpBridge({
      cdpWsUrl: state.cdpWsUrl,
      tunnelWs: state.conn!.rawSocket,
      // No-op for NAS: no window to minimize/restore
      onNewTarget: () => {},
    });
    // The rules may have gone while the bridge was opening.
    if (!deviceRules?.holding || deviceRulesUrl !== state.cdpWsUrl) {
      sessionBridge.close();
      throw new Error("the device's rules did not stay in the browser");
    }
    state.currentCdpBridge = sessionBridge;

    // Tell the server Chrome is ready
    send({
      type: "sessionReady",
      cdpVersion: state.versionInfo as {
        Browser: string;
        webSocketDebuggerUrl: string;
      },
    });

    log(
      `Session started, CDP bridge active (${(state.versionInfo as { Browser?: string }).Browser || "unknown"})`,
    );
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log(`ERROR: Failed to start session: ${error}`);
    send({ type: "sessionError", error });
    log("Status: connected");
  }
}

async function reloadAllPages(): Promise<void> {
  if (!state.cdpWsUrl) return;
  const match = state.cdpWsUrl.match(/:(\d+)\//);
  if (!match) return;
  const port = match[1];

  const targets: { id: string; type: string; webSocketDebuggerUrl?: string }[] = await new Promise(
    (resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${port}/json`, (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            reject(new Error("Invalid JSON from /json"));
          }
        });
      });
      req.on("error", reject);
      req.setTimeout(3000, () => {
        req.destroy();
        reject(new Error("Timeout"));
      });
    },
  );

  const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
  log(`Reloading ${pages.length} page(s) after CDP release`);

  for (const page of pages) {
    try {
      const pageWs = new WebSocket(page.webSocketDebuggerUrl!);
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          pageWs.close();
          reject(new Error("Timeout"));
        }, 3000);
        pageWs.on("open", () => {
          pageWs.send(JSON.stringify({ id: 1, method: "Page.reload" }));
          setTimeout(() => {
            clearTimeout(timeout);
            pageWs.close();
            resolve();
          }, 200);
        });
        pageWs.on("error", (err) => {
          clearTimeout(timeout);
          reject(err);
        });
      });
    } catch (err) {
      log(`Failed to reload page ${page.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export async function handleReleaseCdp(): Promise<void> {
  if (!state.currentCdpBridge || !state.cdpWsUrl || !state.conn?.isOpen) return;

  // A stopSession queued behind us would tear the fresh bridge down again
  // within milliseconds, so skip the reconnect and the page reload. Still
  // close the bridge, so stopSession finds no stale handle to close.
  if (state.pendingStopSession) {
    log("releaseCdp: stopSession queued, short-circuiting (closing bridge only)");
    state.currentCdpBridge.close();
    state.currentCdpBridge = null;
    return;
  }

  log("Releasing CDP bridge (resetting session state)...");
  state.currentCdpBridge.close();
  state.currentCdpBridge = null;

  // No-op: no window to restore in NAS mode (Chrome runs in Xvfb)

  // Reopen with a fresh CDP session. The device's own rules are not the
  // server's state and stay as they are.
  try {
    await ensureDeviceRules(state.cdpWsUrl);
    const freshBridge = await createCdpBridge({
      cdpWsUrl: state.cdpWsUrl,
      tunnelWs: state.conn.rawSocket,
      onNewTarget: () => {},
    });
    // The rules may have gone while the bridge was opening.
    if (!deviceRules?.holding || deviceRulesUrl !== state.cdpWsUrl) {
      freshBridge.close();
      throw new Error("the device's rules did not stay in the browser");
    }
    state.currentCdpBridge = freshBridge;
    log("CDP bridge reconnected (fresh session)");
    // Same check for a stopSession that arrived during the reconnect: it
    // closes this bridge next, so reloading every page first is wasted.
    if (state.pendingStopSession) {
      log("releaseCdp: stopSession queued during reconnect, skipping page reload");
      return;
    }
    await reloadAllPages();
  } catch (err) {
    log(
      `ERROR: Failed to reconnect CDP bridge: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function handleCdpVersionRequest(): Promise<void> {
  if (!state.versionInfo) {
    // Fetch fresh version info from Chrome
    try {
      state.versionInfo = await fetchCdpVersion(5, 500);
      state.cdpWsUrl = state.versionInfo.webSocketDebuggerUrl as string;
    } catch {
      log("CDP version request but Chrome not available");
      return;
    }
  }

  log(
    `  -> cdpVersionResponse (${(state.versionInfo as { Browser?: string }).Browser || "unknown"})`,
  );
  send({
    type: "cdpVersionResponse",
    version: state.versionInfo,
  });
}

export function stopSession(): void {
  // Once a stop is actually running, a releaseCdp queued behind it must not
  // short-circuit on its account.
  state.pendingStopSession = false;
  if (state.currentCdpBridge) {
    log("Closing CDP bridge...");
    state.currentCdpBridge.close();
    state.currentCdpBridge = null;
  }
  stopVncRelay();
  state.lastCursorPos = null;
  // Reset cloud log-forwarding to safe defaults — the next session's
  // logConfig will refresh this if needed.
  state.logForwardingVerbose = false;
  // Chrome keeps running — it's managed by the entrypoint, not the tunnel client.
  // So do the device's rules in it.
}

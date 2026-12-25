/**
 * Keeps the device's rules in the browser, and lets no input through without them.
 */
import { openDeviceRules, type DeviceRules } from "../device-rules.js";
import { state } from "./state.js";
import { log } from "./log.js";
import { fetchCdpVersion } from "./cdp.js";

// Input-vs-capture gate. While an OS/CDP input command (click, type,
// scroll) is running, screenshot captures are skipped so the live-view
// poll can't compete for the X server / Chrome CDP and starve the input.
// Run 523: live-view polling at ~5/sec made every opener clickAt exceed
// its budget and time out; gating drops the overlap to at most the one
// capture already in flight when the input starts.
export let inputInFlight = 0;

export function withInputGate<T>(fn: () => Promise<T>): Promise<T> {
  inputInFlight++;
  return withDeviceRules(fn).finally(() => {
    inputInFlight--;
  });
}

// ============================================================================
// The device's own rules in the browser
// ============================================================================
// No file dialog for a page and no downloads (device-rules.ts), kept in the
// browser over a connection of this client's own. The browser here outlives a
// session and takes input between sessions too, so the rules are not tied to
// a session: they are put in place before the server gets a line to the
// browser and before any input for the server reaches it, and again whenever
// the browser has restarted (a profile switch does that).

export let deviceRules: DeviceRules | null = null;
/** The browser the rules are in: its address changes with every start. */
export let deviceRulesUrl: string | null = null;
let deviceRulesOpening: Promise<void> | null = null;

/**
 * Make sure the rules are in the running browser. Throws when they cannot be
 * put there, and the caller then does not do what it was asked.
 */
export async function ensureDeviceRules(browserWsUrl?: string): Promise<void> {
  if (deviceRules?.holding && (!browserWsUrl || browserWsUrl === deviceRulesUrl)) return;
  // One attempt at a time; whoever else asks waits for it.
  deviceRulesOpening ??= (async () => {
    const url =
      browserWsUrl ?? ((await fetchCdpVersion(5, 500)).webSocketDebuggerUrl as string | undefined);
    if (!url) throw new Error("Chrome browser-level CDP URL unavailable");
    deviceRules?.close();
    deviceRules = null;
    const opened = await openDeviceRules(url, {
      log,
      onLost: () => {
        if (deviceRules !== opened) return;
        deviceRules = null;
        // The browser went away, or will not keep the rules: the server's
        // line to it goes too. The next request puts them back first.
        if (state.currentCdpBridge) {
          log("Closing CDP bridge: the device's rules are no longer in the browser");
          state.currentCdpBridge.close();
          state.currentCdpBridge = null;
        }
      },
    });
    deviceRules = opened;
    deviceRulesUrl = url;
  })().finally(() => {
    deviceRulesOpening = null;
  });
  await deviceRulesOpening;
}

/**
 * Run something that drives the browser for the server, with the rules in
 * place. Starts at once when they already are, so the order of the server's
 * requests is kept.
 */
export function withDeviceRules<T>(fn: () => Promise<T>): Promise<T> {
  return deviceRules?.holding ? fn() : ensureDeviceRules().then(fn);
}

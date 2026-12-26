/**
 * Tunnel WebSocket client for NAS/home server deployment.
 *
 * Adapted from desktop/src/main/tunnel-client.ts.
 * Key differences from the desktop version:
 *   - No Chrome spawning — Chrome is already running in the container
 *   - No window minimize/restore — headless via Xvfb, no-ops
 *   - Config from env vars instead of JSON file
 *   - Connects to existing Chrome at 127.0.0.1:9222
 */

import { startVncRelay, handleVncData, stopVncRelay } from "./vnc-relay.js";
import type { ServerMessage } from "./protocol.js";
import { TunnelConnection } from "./tunnel-connection.js";
import { canSwitch } from "./browser/chrome-profile.js";
import { keepHomeAddress } from "./browser/home-address.js";
import { state } from "./browser/state.js";
import { logTrace, log, withStep, send } from "./browser/log.js";
import { withInputGate, withDeviceRules } from "./browser/rules-in-browser.js";
import { handleTypeText, handleClearInput } from "./browser/typing.js";
import {
  handleScrollWheel,
  handleMouseMove,
  handleClickElement,
  handleClickAt,
} from "./browser/pointer.js";
import { handleScreenshotRequest } from "./browser/screenshot.js";
import {
  handleRawMouseEvent,
  handleRawScrollEvent,
  handleRawKeyEvent,
} from "./browser/raw-input.js";
import { handleScrollRevealLazyContent, handleOpenPage } from "./browser/pages.js";
import {
  enqueueLifecycle,
  handleStartSession,
  stopSession,
  handleReleaseCdp,
  handleCdpVersionRequest,
  handleOpenProfile,
} from "./browser/session.js";

// Capabilities advertised in the startup log so a quick `docker logs` grep
// can confirm which dispatcher build is running (helps disambiguate cached
// vs. fresh image pulls).
const SUPPORTED_HANDLERS = [
  "typeText",
  "clearInput",
  "scrollWheel",
  "mouseMove",
  "screenshotRequest",
  "clickElement",
  "clickAt",
  "scrollRevealLazyContent",
  "rawMouseEvent",
  "rawScrollEvent",
  "rawKeyEvent",
  "openPage",
  "openProfile",
  "logConfig",
  "clientLog",
];

interface TunnelConfig {
  serverUrl: string;
  apiToken: string;
  /**
   * Real build identity (from .build-info.json or SJS_BROWSER_BUILD_VERSION),
   * sent in the auth message so the server's tunnel registry — and the
   * dashboard — can show which code revision is actually running. Required:
   * a static placeholder would be useless for verifying updates.
   */
  buildVersion: string;
  /**
   * The IMAGE's version, which `buildVersion` above deliberately does not
   * report: it prefers the auto-updated tarball, so an instance on a stale
   * image still shows a current version. Sent separately so the dashboard can
   * tell "app is current" from "everything is current" — see the note in
   * main.ts for the month-long instance of exactly that.
   */
  imageVersion: string;
}

// =============================================================================
// Message handling
// =============================================================================

function handleMessage(msg: ServerMessage): void {
  if (msg.type !== "cdp" && msg.type !== "cdpBinary") {
    logTrace(`  <- ${msg.type}`);
  }

  switch (msg.type) {
    case "startSession":
      log(
        `  Config: headed=${msg.config.headed ?? true}, startUrl=${msg.config.startUrl || "(none)"}, profileId=${msg.config.profileId ?? "(none)"}`,
      );
      enqueueLifecycle("startSession", () => handleStartSession(msg.config, msg.requestId));
      break;

    case "stopSession":
      enqueueLifecycle("stopSession", async () => {
        stopSession();
        log("Status: connected");
      });
      break;

    case "releaseCdp":
      enqueueLifecycle("releaseCdp", handleReleaseCdp);
      break;

    case "cdpVersionRequest":
      handleCdpVersionRequest();
      break;

    case "typeText":
      withStep(msg.stepId, () =>
        withInputGate(() => handleTypeText(msg.text, msg.charDelayMs, msg.submitAfter ?? false)),
      ).catch((err) => {
        log(`ERROR: typeText failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      break;

    case "clearInput":
      withStep(msg.stepId, () => withInputGate(() => handleClearInput())).catch((err) => {
        log(`ERROR: clearInput failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      break;

    case "scrollWheel":
      withStep(msg.stepId, () =>
        withInputGate(() => handleScrollWheel(msg.mouseX, msg.mouseY, msg.steps)),
      ).catch((err) => {
        log(`ERROR: scrollWheel failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      break;

    case "mouseMove":
      withStep(msg.stepId, () => withInputGate(() => handleMouseMove(msg.steps))).catch((err) => {
        log(`ERROR: mouseMove failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      break;

    case "screenshotRequest":
      withStep(msg.stepId, () =>
        handleScreenshotRequest(
          msg.requestId,
          msg.format || "jpeg",
          msg.quality ?? 50,
          msg.viaX11 ?? false,
        ),
      ).catch((err) => {
        log(`ERROR: screenshot failed: ${err instanceof Error ? err.message : String(err)}`);
        send({ type: "screenshotResponse", requestId: msg.requestId, data: null });
      });
      break;

    case "clickElement":
      withStep(msg.stepId, () =>
        withInputGate(() =>
          handleClickElement(msg.requestId, msg.selector, msg.timeout, msg.modifiers, msg.button),
        ),
      ).catch((err) => {
        const error = err instanceof Error ? err.message : String(err);
        log(`ERROR: clickElement failed: ${error}`);
        send({ type: "clickElementResponse", requestId: msg.requestId, success: false, error });
      });
      break;

    case "clickAt":
      withStep(msg.stepId, () =>
        withInputGate(() =>
          handleClickAt(msg.requestId, msg.x, msg.y, msg.timeout, msg.modifiers, msg.button),
        ),
      ).catch((err) => {
        const error = err instanceof Error ? err.message : String(err);
        log(`ERROR: clickAt failed: ${error}`);
        send({ type: "clickAtResponse", requestId: msg.requestId, success: false, error });
      });
      break;

    case "scrollRevealLazyContent":
      withStep(msg.stepId, () =>
        withInputGate(() =>
          handleScrollRevealLazyContent(
            msg.requestId,
            msg.viewport,
            msg.maxRounds,
            msg.noChangeLimit,
          ),
        ),
      ).catch((err) => {
        const error = err instanceof Error ? err.message : String(err);
        log(`ERROR: scrollRevealLazyContent failed: ${error}`);
        send({
          type: "scrollRevealLazyContentResponse",
          requestId: msg.requestId,
          success: false,
          totalScrollSteps: 0,
          finalHeight: 0,
          error,
        });
      });
      break;

    case "logConfig":
      // Server is opening an import run — switch on debug forwarding if it asked
      // for verbose logs; otherwise we still forward info+ levels by default.
      state.logForwardingVerbose = !!msg.verbose;
      log(
        `Log forwarding: ${state.logForwardingVerbose ? "verbose (debug+)" : "info+"} (run ${msg.runId ?? "(none)"})`,
      );
      break;

    case "setMinimized":
      // No-op in NAS mode — Chrome runs in Xvfb, no window to minimize
      log(`setMinimized(${msg.minimized}) — ignored (NAS mode)`);
      break;

    case "startVnc":
      startVncRelay(send);
      break;

    case "stopVnc":
      stopVncRelay();
      break;

    case "vncData":
      handleVncData(msg.data);
      break;

    case "rawMouseEvent":
      withDeviceRules(() => handleRawMouseEvent(msg)).catch((err) => {
        log(`ERROR: rawMouseEvent failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      break;

    case "rawScrollEvent":
      withDeviceRules(() => handleRawScrollEvent(msg)).catch((err) => {
        log(`ERROR: rawScrollEvent failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      break;

    case "rawKeyEvent":
      withDeviceRules(() => handleRawKeyEvent(msg)).catch((err) => {
        log(`ERROR: rawKeyEvent failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      break;

    case "openPage":
      withDeviceRules(() => handleOpenPage(msg.requestId, msg.url)).catch((err) => {
        const error = err instanceof Error ? err.message : String(err);
        log(`ERROR: openPage failed: ${error}`);
        send({ type: "openPageResponse", requestId: msg.requestId, success: false, error });
      });
      break;

    case "openProfile":
      enqueueLifecycle("openProfile", () => handleOpenProfile(msg.requestId, msg.profileId));
      break;

    case "cdp":
    case "cdpBinary":
      // Handled by the CDP bridge listener
      break;

    default:
      log(`Unknown message type: ${(msg as { type: string }).type}`);
  }
}

// =============================================================================
// Connection management
// =============================================================================

/**
 * What this image can do, for the server. `openProfile`: an older one keeps one
 * profile for everyone. `keepsApart`: no page reaches the network the device is
 * in, and nobody gets at another account's files, so the browser can be given to
 * someone it is shared with. This client updates itself and the image doesn't,
 * so the image says it (chrome-common.sh).
 */
export function features({
  switches = canSwitch(),
  env = process.env,
}: { switches?: boolean; env?: NodeJS.ProcessEnv } = {}): string[] {
  return [
    ...(switches ? ["openProfile"] : []),
    ...(env.SJS_BROWSER_KEEPS_APART === "1" ? ["keepsApart"] : []),
  ];
}

export function connect(config: TunnelConfig): void {
  if (!config.serverUrl || !config.apiToken) {
    log("ERROR: SJS_SERVER_URL and SJS_API_TOKEN are required");
    process.exit(1);
  }

  log(`Handlers: ${SUPPORTED_HANDLERS.join(", ")}`);

  if (!state.conn) {
    state.conn = new TunnelConnection({
      serverUrl: config.serverUrl,
      auth: {
        token: config.apiToken,
        version: config.buildVersion,
        imageVersion: config.imageVersion,
        headless: true,
        features: features(),
      },
      log,
      onStatusChange: (s) => log(`Status: ${s}`),
      onAuthOk: (msg) => {
        // First: everything that opens a page comes after this message.
        keepHomeAddress(msg.seenFrom);
        state.cloudLogsEnabled = true;
        log(`  Profile ID: ${msg.profileId}`);
      },
      onMessage: (msg) => handleMessage(msg as ServerMessage),
      onDisconnect: ({ code }) => {
        state.cloudLogsEnabled = false;
        stopSession();
        // The server uses 4004 for hard auth failure — bail rather than
        // burn CPU on a token that will never authenticate.
        if (code === 4004) process.exit(1);
      },
    });
  }

  state.conn.connect();
}

export function disconnect(): void {
  state.conn?.disconnect();
  stopSession();
}

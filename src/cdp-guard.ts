/**
 * What this device will not do for the server.
 *
 * The server drives the browser through the tunnel, and the bridge used to
 * pass on every command it sent. That is the job for pages: an import opens
 * job sites, reads them and fills in forms in a browser profile that exists
 * for it. It is more than the job for the machine around the browser. The
 * same protocol can open `file:` addresses, attach any file on disk to an
 * upload field, choose where a download is written and grant a page the
 * clipboard, so a server that was taken over could read and write this
 * person's files through the device.
 *
 * Nothing the server does needs those, so they stop here:
 *
 * - only the command families that work inside pages are run
 *   (`PAGE_DOMAINS`); a family this file does not know is refused, so a new
 *   one in a later browser version starts out closed;
 * - an address that is not a web address is not opened (`file:`, `chrome:`,
 *   `view-source:`, `javascript:` and the rest);
 * - no file from this machine is attached to a page, by an upload field or
 *   by a drag;
 * - no page is granted a permission (clipboard, camera, location);
 * - no page is handed the protocol itself, which would let it send commands
 *   around this file;
 * - the server's download setting never reaches the browser: the device
 *   refuses downloads itself (device-rules.ts) and the server is told its
 *   command ran;
 * - the server cannot switch the system's file dialog back on for a page.
 *
 * What a command cannot decide is in device-rules.ts: the file dialog a
 * click opens and the download a page starts, which the device switches off
 * in the browser over a connection of its own.
 *
 * What stays: everything inside the pages of the import's own profile,
 * cookies included. That profile is the server's workplace.
 *
 * The bridge sends the browser the command as this file read it, written out
 * again, and drops what it cannot read, so the browser never gets a command
 * in a form that was not inspected.
 *
 * In this image the machine around the browser is the container: its files
 * hold the device key and every profile's sign-ins.
 *
 * MIRROR: the desktop repo carries the same file (src/main/cdp-guard.ts) and
 * the same cases (src/main/__tests__/cdp-guard.test.ts). A change here
 * belongs there too.
 */

import { DEVICE_WORLD_PREFIX } from "./page-focus.js";

export interface CdpCommand {
  id?: number;
  method?: string;
  sessionId?: string;
  params?: Record<string, unknown>;
}

export type GuardVerdict =
  | { action: "pass" }
  /** Send `command` to the browser in place of what the server sent. */
  | { action: "rewrite"; command: CdpCommand }
  /** Do not send it; answer the server with `reason` as the error. */
  | { action: "refuse"; reason: string }
  /** Do not send it; tell the server it ran, with `result` as its answer. */
  | { action: "answer"; result: Record<string, unknown> };

/**
 * The command families that act inside pages and the browser's own windows.
 * The first group is what the automation library sends (read from its
 * source) and what the server sends itself; the second is page-scoped
 * families a later version may start using. Left out on purpose: FileSystem,
 * Extensions, SystemInfo, Tethering, PWA, Cast, DeviceAccess and the like,
 * which reach the machine or the network around the browser.
 */
const PAGE_DOMAINS = new Set([
  "Accessibility",
  "Browser",
  "CSS",
  "Console",
  "DOM",
  "Emulation",
  "Fetch",
  "HeapProfiler",
  "IO",
  "Input",
  "Inspector",
  "Log",
  "Network",
  "Page",
  "Profiler",
  "Runtime",
  "Security",
  "Storage",
  "Target",
  "Tracing",

  "Animation",
  "Audits",
  "CacheStorage",
  "DOMSnapshot",
  "DOMStorage",
  "IndexedDB",
  "LayerTree",
  "Media",
  "Overlay",
  "Performance",
  "PerformanceTimeline",
  "Schema",
  "ServiceWorker",
  "WebAudio",
  "WebAuthn",
]);

/** Schemes a run may open. `data:` is how a built page starts. */
const WEB_SCHEMES = new Set(["http:", "https:", "data:", "blob:"]);

/**
 * The two `about:` pages a run starts from. Any other `about:` name is the
 * browser's own page under another spelling (about:settings is
 * chrome://settings in the address bar). Chrome 158 does not open those for a
 * command (tried 2026-12-15: a blank page, or `about:blank#blocked`), but
 * nothing here should rest on that.
 */
const ABOUT_PAGES = new Set(["blank", "srcdoc"]);

/**
 * Breakpoints and pausing. The automation library uses them only to measure
 * script coverage, which the server never asks for (checked 2026-12-15).
 */
const PAUSING_DOMAINS = new Set(["Debugger", "DOMDebugger", "EventBreakpoints"]);

/** Commands that make or reach a named world in a page. */
const WORLD_COMMANDS = new Set([
  "Page.createIsolatedWorld",
  "Page.addScriptToEvaluateOnNewDocument",
]);

/** Commands that load an address the server names. */
const ADDRESS_COMMANDS = new Set([
  "Page.navigate",
  "Target.createTarget",
  "Network.loadNetworkResource",
  // May point a request the page made at another address.
  "Fetch.continueRequest",
  "Network.continueInterceptedRequest",
]);

const REFUSED: Record<string, string> = {
  "DOM.setFileInputFiles": "this device does not attach its files to a page",
  "Page.handleFileChooser": "this device does not attach its files to a page",
  "Browser.grantPermissions": "this device does not grant pages permissions",
  "Browser.setPermission": "this device does not grant pages permissions",
  // Gives a page a way to send commands itself, past this file.
  "Target.exposeDevToolsProtocol": "this device does not hand a page the browser's controls",
  // Points the browser at other debugging endpoints on the network.
  "Target.setRemoteLocations": "this device does not look for other browsers",
  // Carries another command as text, which nothing here would have read.
  // The automation library addresses a tab by session id instead.
  "Target.sendMessageToTarget": "this device runs no command wrapped in another",
};

/**
 * Never passed on, whatever they ask for. The browser undoes a download
 * setting when the connection that made it ends, for everyone: a refusal
 * written into the server's own command would last until the server dropped
 * the session it sent it on, and would take the device's refusal with it.
 */
const DOWNLOAD_COMMANDS = new Set(["Browser.setDownloadBehavior", "Page.setDownloadBehavior"]);

function isWebAddress(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "about:") return ABOUT_PAGES.has(parsed.pathname);
    return WEB_SCHEMES.has(parsed.protocol);
  } catch {
    // Not an address the browser would open either; say no here, where the
    // reason can be given.
    return false;
  }
}

/** Decide what happens to one command from the server. */
export function guardCommand(command: CdpCommand): GuardVerdict {
  const method = command.method;
  // A reply or an event has no method, and the server sends neither; the
  // browser ignores it.
  if (method === undefined) return { action: "pass" };
  if (typeof method !== "string") {
    return { action: "refuse", reason: "this device runs named commands only" };
  }

  if (PAUSING_DOMAINS.has(method.split(".")[0])) {
    // A paused page holds the device's own question (page-focus.ts) while
    // the server rewrites what it will be answered with, then lets it go.
    return { action: "refuse", reason: "this device does not let a page be paused" };
  }
  if (!PAGE_DOMAINS.has(method.split(".")[0])) {
    return { action: "refuse", reason: "this device runs commands for pages only" };
  }
  if (Object.hasOwn(REFUSED, method)) return { action: "refuse", reason: REFUSED[method] };

  if (method === "Input.dispatchDragEvent") {
    // A drag can carry file paths, which the page then reads as files.
    const files = (command.params?.data as { files?: unknown } | undefined)?.files;
    if (Array.isArray(files) && files.length > 0) {
      return { action: "refuse", reason: "this device does not attach its files to a page" };
    }
  }

  if (WORLD_COMMANDS.has(method)) {
    const worldName = command.params?.worldName;
    if (typeof worldName === "string" && worldName.startsWith(DEVICE_WORLD_PREFIX)) {
      // The world the device asks its own questions in (page-focus.ts).
      return { action: "refuse", reason: "this device keeps its own world to itself" };
    }
  }

  if (ADDRESS_COMMANDS.has(method)) {
    const url = command.params?.url;
    if (typeof url === "string" && url !== "" && !isWebAddress(url)) {
      return { action: "refuse", reason: "this device opens web addresses only" };
    }
  }

  if (DOWNLOAD_COMMANDS.has(method)) {
    // The server's side gets the answer it waits for. Downloads stay
    // refused, by the device's own setting.
    return { action: "answer", result: {} };
  }

  if (method === "Emulation.setFocusEmulationEnabled") {
    // Under focus emulation a page says it has the keyboard focus whether it
    // has it or not, and that is the question page-focus.ts asks before
    // anything is typed through the system. The automation library turns it
    // on for every page it drives, so passed on, it made that check say yes
    // every time (found 2026-12-15). The server is told it ran; pages go on
    // reporting the focus they really have.
    return { action: "answer", result: {} };
  }

  if (method === "Page.setInterceptFileChooserDialog") {
    // "Off" would hand file choices back to the system's dialog. The
    // device's own setting keeps it shut either way; this keeps the
    // server's copy saying the same.
    return {
      action: "rewrite",
      command: { ...command, params: { ...command.params, enabled: true } },
    };
  }

  return { action: "pass" };
}

/**
 * True for what the browser says that the server must not hear: that a world
 * of the device's own was made, with the id that reaches it. Without it the
 * server would have to guess the id in the moment between the world being
 * made and the device's question.
 */
export function hiddenFromServer(message: {
  method?: unknown;
  params?: { context?: { name?: unknown } };
}): boolean {
  const name = message.params?.context?.name;
  return (
    message.method === "Runtime.executionContextCreated" &&
    typeof name === "string" &&
    name.startsWith(DEVICE_WORLD_PREFIX)
  );
}

/** The answer the server gets for a command the device answered itself. */
export function answered(
  command: CdpCommand,
  result: Record<string, unknown>,
): CdpCommand & { result: object } {
  return {
    id: command.id,
    ...(command.sessionId ? { sessionId: command.sessionId } : {}),
    result,
  };
}

/** The answer the server gets for a command that was refused. */
export function refusal(command: CdpCommand, reason: string): CdpCommand & { error: object } {
  return {
    id: command.id,
    ...(command.sessionId ? { sessionId: command.sessionId } : {}),
    error: { code: -32000, message: `Refused by the device: ${reason}` },
  };
}

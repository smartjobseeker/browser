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
 * - an address that is not a web address is not opened (`file:`, `chrome:`,
 *   `view-source:`, `javascript:` and the rest);
 * - no file from this machine is attached to a page;
 * - no page is granted a permission (clipboard, camera, location);
 * - downloads are switched off for the run, wherever the server asked them
 *   to go.
 *
 * What stays: everything inside the pages of the import's own profile,
 * cookies included. That profile is the server's workplace.
 *
 * In this image the machine around the browser is the container: its files
 * hold the device key and every profile's sign-ins.
 *
 * MIRROR: the desktop repo carries the same file (src/main/cdp-guard.ts) and
 * the same cases (src/main/__tests__/cdp-guard.test.ts). A change here
 * belongs there too.
 */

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
  | { action: "refuse"; reason: string };

/** Schemes a run may open. `about:` and `data:` are how a blank or built page starts. */
const WEB_SCHEMES = new Set(["http:", "https:", "about:", "data:", "blob:"]);

/** Commands that load an address the server names. */
const ADDRESS_COMMANDS = new Set([
  "Page.navigate",
  "Target.createTarget",
  "Network.loadNetworkResource",
]);

const REFUSED: Record<string, string> = {
  "DOM.setFileInputFiles": "this device does not attach its files to a page",
  "Page.handleFileChooser": "this device does not attach its files to a page",
  "Browser.grantPermissions": "this device does not grant pages permissions",
  "Browser.setPermission": "this device does not grant pages permissions",
};

const DOWNLOAD_COMMANDS = new Set(["Browser.setDownloadBehavior", "Page.setDownloadBehavior"]);

function isWebAddress(url: string): boolean {
  try {
    return WEB_SCHEMES.has(new URL(url).protocol);
  } catch {
    // Not an address the browser would open either; say no here, where the
    // reason can be given.
    return false;
  }
}

/** Decide what happens to one command from the server. */
export function guardCommand(command: CdpCommand): GuardVerdict {
  const method = command.method;
  if (!method) return { action: "pass" };

  if (method in REFUSED) return { action: "refuse", reason: REFUSED[method] };

  if (ADDRESS_COMMANDS.has(method)) {
    const url = command.params?.url;
    if (typeof url === "string" && url !== "" && !isWebAddress(url)) {
      return { action: "refuse", reason: "this device opens web addresses only" };
    }
  }

  if (DOWNLOAD_COMMANDS.has(method)) {
    // Kept as a command, so the server's side gets its answer: with
    // downloads off and without the folder it named.
    const { downloadPath: _downloadPath, ...params } = command.params ?? {};
    return {
      action: "rewrite",
      command: { ...command, params: { ...params, behavior: "deny" } },
    };
  }

  return { action: "pass" };
}

/** The answer the server gets for a command that was refused. */
export function refusal(command: CdpCommand, reason: string): CdpCommand & { error: object } {
  return {
    id: command.id,
    ...(command.sessionId ? { sessionId: command.sessionId } : {}),
    error: { code: -32000, message: `Refused by the device: ${reason}` },
  };
}

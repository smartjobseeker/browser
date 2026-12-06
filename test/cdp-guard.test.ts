/**
 * What the device refuses to do for the server, command by command.
 *
 * MIRROR: the desktop repo carries the same cases for its copy of
 * cdp-guard.ts (src/main/__tests__/cdp-guard.test.ts). A case added here
 * belongs there too.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { guardCommand, refusal } from "../src/cdp-guard.js";

const navigate = (url: string) => guardCommand({ id: 1, method: "Page.navigate", params: { url } });

describe("addresses", () => {
  it("opens web addresses and the blank and built pages a run starts from", () => {
    for (const url of [
      "https://example.com/jobs?q=1",
      "http://example.com",
      "about:blank",
      "data:text/html,<p>hi</p>",
      "blob:https://example.com/3f0c",
    ]) {
      assert.deepEqual(navigate(url), { action: "pass" }, url);
    }
  });

  it("does not open a file on this machine, however the address is written", () => {
    for (const url of [
      "file:///etc/passwd",
      "FILE:///C:/Users/alex/Documents/notes.txt",
      "  file:///etc/passwd",
      "file:/etc/passwd",
      "view-source:file:///etc/passwd",
    ]) {
      assert.equal(navigate(url).action, "refuse", url);
    }
  });

  it("does not open the browser's own pages or run a script as an address", () => {
    for (const url of ["chrome://settings", "devtools://devtools", "javascript:alert(1)"]) {
      assert.equal(navigate(url).action, "refuse", url);
    }
  });

  it("refuses what is not an address at all", () => {
    assert.equal(navigate("etc/passwd").action, "refuse");
  });

  it("holds for a new tab and for a resource loaded by address", () => {
    assert.equal(
      guardCommand({ id: 2, method: "Target.createTarget", params: { url: "file:///etc/passwd" } })
        .action,
      "refuse",
    );
    assert.equal(
      guardCommand({
        id: 3,
        method: "Network.loadNetworkResource",
        params: { frameId: "f", url: "file:///etc/passwd" },
      }).action,
      "refuse",
    );
    assert.deepEqual(
      guardCommand({ id: 4, method: "Target.createTarget", params: { url: "about:blank" } }),
      { action: "pass" },
    );
  });

  it("leaves a command that names no address alone", () => {
    assert.deepEqual(guardCommand({ id: 5, method: "Target.createTarget", params: { url: "" } }), {
      action: "pass",
    });
    assert.deepEqual(guardCommand({ id: 6, method: "Page.navigate" }), { action: "pass" });
  });
});

describe("this machine's files and permissions", () => {
  it("attaches no local file to a page", () => {
    const verdict = guardCommand({
      id: 7,
      method: "DOM.setFileInputFiles",
      params: { files: ["/home/alex/.ssh/id_ed25519"], nodeId: 4 },
    });
    assert.equal(verdict.action, "refuse");
  });

  it("grants no page a permission", () => {
    for (const method of ["Browser.grantPermissions", "Browser.setPermission"]) {
      assert.equal(guardCommand({ id: 8, method, params: {} }).action, "refuse", method);
    }
  });

  it("switches downloads off and drops the folder the server named", () => {
    assert.deepEqual(
      guardCommand({
        id: 9,
        method: "Browser.setDownloadBehavior",
        params: {
          behavior: "allowAndName",
          browserContextId: "ctx",
          downloadPath: "/home/alex/.config/autostart",
          eventsEnabled: true,
        },
      }),
      {
        action: "rewrite",
        command: {
          id: 9,
          method: "Browser.setDownloadBehavior",
          params: { behavior: "deny", browserContextId: "ctx", eventsEnabled: true },
        },
      },
    );
    assert.equal(
      guardCommand({ id: 10, method: "Page.setDownloadBehavior", params: { behavior: "allow" } })
        .action,
      "rewrite",
    );
  });
});

describe("everything else", () => {
  it("passes: the pages of the run are the server's to drive", () => {
    for (const method of [
      "Page.enable",
      "Runtime.evaluate",
      "Input.dispatchMouseEvent",
      "Network.getCookies",
      "Target.setAutoAttach",
      "Page.captureScreenshot",
    ]) {
      assert.deepEqual(guardCommand({ id: 11, method, params: {} }), { action: "pass" }, method);
    }
  });

  it("passes what is not a command", () => {
    assert.deepEqual(guardCommand({ id: 12 }), { action: "pass" });
  });
});

describe("the answer to a refused command", () => {
  it("carries the command's id and session, so the server's wait ends", () => {
    assert.deepEqual(
      refusal({ id: 13, method: "Page.navigate", sessionId: "s1" }, "web addresses only"),
      {
        id: 13,
        sessionId: "s1",
        error: { code: -32000, message: "Refused by the device: web addresses only" },
      },
    );
    assert.deepEqual(refusal({ id: 14, method: "Page.navigate" }, "x"), {
      id: 14,
      error: { code: -32000, message: "Refused by the device: x" },
    });
  });
});

/**
 * What the device refuses to do for the server, command by command.
 *
 * MIRROR: the desktop repo carries the same cases for its copy of
 * cdp-guard.ts (src/main/__tests__/cdp-guard.test.ts). A case added here
 * belongs there too.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { answered, guardCommand, hiddenFromServer, refusal } from "../src/cdp-guard.js";

const navigate = (url: string) => guardCommand({ id: 1, method: "Page.navigate", params: { url } });

describe("addresses", () => {
  it("opens web addresses and the blank and built pages a run starts from", () => {
    for (const url of [
      "https://example.com/jobs?q=1",
      "http://example.com",
      "about:blank",
      "about:blank#start",
      "about:srcdoc",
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
    for (const url of [
      "chrome://settings",
      "devtools://devtools",
      "javascript:alert(1)",
      "about:settings",
      "about:version",
      "about:downloads",
      "about:flags",
    ]) {
      assert.equal(navigate(url).action, "refuse", url);
    }
  });

  it("refuses what is not an address at all", () => {
    assert.equal(navigate("etc/passwd").action, "refuse");
  });

  it("holds for a request the server points somewhere else", () => {
    assert.equal(
      guardCommand({
        id: 30,
        method: "Fetch.continueRequest",
        params: { requestId: "r", url: "file:///etc/passwd" },
      }).action,
      "refuse",
    );
    assert.deepEqual(
      guardCommand({ id: 31, method: "Fetch.continueRequest", params: { requestId: "r" } }),
      { action: "pass" },
    );
    assert.equal(
      guardCommand({
        id: 38,
        method: "Network.continueInterceptedRequest",
        params: { interceptionId: "i", url: "file:///etc/passwd" },
      }).action,
      "refuse",
    );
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

  it("attaches no local file by a drag either, and lets a drag without files through", () => {
    const drag = (files: string[]) =>
      guardCommand({
        id: 32,
        method: "Input.dispatchDragEvent",
        params: { type: "drop", x: 1, y: 1, data: { items: [], files, dragOperationsMask: 1 } },
      });
    assert.equal(drag(["/home/alex/.ssh/id_ed25519"]).action, "refuse");
    assert.deepEqual(drag([]), { action: "pass" });
  });

  it("grants no page a permission", () => {
    for (const method of ["Browser.grantPermissions", "Browser.setPermission"]) {
      assert.equal(guardCommand({ id: 8, method, params: {} }).action, "refuse", method);
    }
  });

  it("never passes a download setting on, whatever it asks for", () => {
    // Not even one that refuses: the browser undoes it when the server drops
    // the session it was sent on, and the device's own refusal with it.
    for (const behavior of ["allowAndName", "allow", "default", "deny"]) {
      assert.deepEqual(
        guardCommand({
          id: 9,
          method: "Browser.setDownloadBehavior",
          sessionId: "a-browser-session-of-the-servers",
          params: {
            behavior,
            browserContextId: "ctx",
            downloadPath: "/home/alex/.config/autostart",
            eventsEnabled: true,
          },
        }),
        { action: "answer", result: {} },
        behavior,
      );
    }
    assert.deepEqual(
      guardCommand({ id: 10, method: "Page.setDownloadBehavior", params: { behavior: "allow" } }),
      { action: "answer", result: {} },
    );
  });

  it("keeps the server out of the world the device asks its questions in", () => {
    for (const method of ["Page.createIsolatedWorld", "Page.addScriptToEvaluateOnNewDocument"]) {
      for (const worldName of ["sjs-device", "sjs-device-3a5a4c1e-0000-4000-8000-000000000000"]) {
        assert.equal(
          guardCommand({ id: 14, method, params: { frameId: "f", source: "1", worldName } }).action,
          "refuse",
          `${method} ${worldName}`,
        );
      }
      assert.deepEqual(
        guardCommand({ id: 15, method, params: { frameId: "f", source: "1", worldName: "util" } }),
        { action: "pass" },
      );
    }
  });

  it("does not let the server pause a page or set a breakpoint", () => {
    for (const method of [
      "Debugger.enable",
      "Debugger.pause",
      "Debugger.evaluateOnCallFrame",
      "DOMDebugger.setInstrumentationBreakpoint",
      "EventBreakpoints.setInstrumentationBreakpoint",
    ]) {
      assert.equal(guardCommand({ id: 16, method }).action, "refuse", method);
    }
  });

  it("does not tell the server where the device's own world is", () => {
    const created = (name: string) => ({
      method: "Runtime.executionContextCreated",
      params: { context: { id: 9, name, uniqueId: "u" } },
    });
    assert.equal(hiddenFromServer(created("sjs-device-3a5a4c1e")), true);
    assert.equal(hiddenFromServer(created("")), false);
    assert.equal(hiddenFromServer(created("__playwright_utility_world__")), false);
    assert.equal(hiddenFromServer({ method: "Runtime.consoleAPICalled" }), false);
  });

  it("does not let the server make every page claim the keyboard focus", () => {
    for (const enabled of [true, false]) {
      assert.deepEqual(
        guardCommand({
          id: 13,
          method: "Emulation.setFocusEmulationEnabled",
          sessionId: "s1",
          params: { enabled },
        }),
        { action: "answer", result: {} },
      );
    }
  });

  it("does not let the server switch the system's file dialog back on", () => {
    assert.deepEqual(
      guardCommand({
        id: 11,
        method: "Page.setInterceptFileChooserDialog",
        sessionId: "s1",
        params: { enabled: false },
      }),
      {
        action: "rewrite",
        command: {
          id: 11,
          method: "Page.setInterceptFileChooserDialog",
          sessionId: "s1",
          params: { enabled: true },
        },
      },
    );
    // Without the field the browser reads "off" as well.
    const bare = guardCommand({ id: 12, method: "Page.setInterceptFileChooserDialog" });
    assert.equal(bare.action, "rewrite");
    assert.deepEqual(bare.action === "rewrite" && bare.command.params, { enabled: true });
  });
});

describe("ways around this file", () => {
  it("does not hand a page the protocol", () => {
    assert.equal(
      guardCommand({ id: 33, method: "Target.exposeDevToolsProtocol", params: { targetId: "t" } })
        .action,
      "refuse",
    );
    assert.equal(
      guardCommand({ id: 34, method: "Target.setRemoteLocations", params: { locations: [] } })
        .action,
      "refuse",
    );
  });

  it("does not run a command that is wrapped inside another", () => {
    assert.equal(
      guardCommand({
        id: 39,
        method: "Target.sendMessageToTarget",
        params: {
          sessionId: "s",
          message: JSON.stringify({
            id: 1,
            method: "Page.navigate",
            params: { url: "file:///etc/passwd" },
          }),
        },
      }).action,
      "refuse",
    );
  });

  it("runs no command family that reaches outside pages, known or new", () => {
    for (const method of [
      "FileSystem.getDirectory",
      "Extensions.loadUnpacked",
      "SystemInfo.getInfo",
      "Tethering.bind",
      "PWA.launchFilesInApp",
      "SomethingNew.doIt",
      "noDomain",
      "",
    ]) {
      assert.equal(guardCommand({ id: 35, method, params: {} }).action, "refuse", method);
    }
  });

  it("is not fooled by a name that is also a property of every object", () => {
    for (const method of ["constructor", "toString", "__proto__", "Page.constructor"]) {
      const verdict = guardCommand({ id: 36, method });
      assert.equal(verdict.action, method.startsWith("Page.") ? "pass" : "refuse", method);
    }
  });

  it("refuses a command whose name is not text", () => {
    assert.equal(
      guardCommand({ id: 37, method: ["Page.navigate"] as unknown as string }).action,
      "refuse",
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
      "Accessibility.getFullAXTree",
      "Emulation.setDeviceMetricsOverride",
      "Fetch.enable",
      "Storage.getCookies",
    ]) {
      assert.deepEqual(guardCommand({ id: 11, method, params: {} }), { action: "pass" }, method);
    }
  });

  it("passes what is not a command", () => {
    assert.deepEqual(guardCommand({ id: 12 }), { action: "pass" });
  });
});

describe("the answer to a command the device answered itself", () => {
  it("carries the command's id and session, and no error", () => {
    assert.deepEqual(answered({ id: 15, method: "Browser.setDownloadBehavior" }, {}), {
      id: 15,
      result: {},
    });
    assert.deepEqual(
      answered({ id: 16, method: "Page.setDownloadBehavior", sessionId: "s1" }, {}),
      { id: 16, sessionId: "s1", result: {} },
    );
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

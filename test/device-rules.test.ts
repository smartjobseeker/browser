/**
 * The rules the device keeps in the browser itself, against a WebSocket server
 * on a local port that stands in for the browser. What the browser does with
 * the commands was tried against a real one; device-rules.ts has the notes.
 *
 * MIRROR: the desktop repo carries the same cases for its copy of
 * device-rules.ts (src/main/__tests__/device-rules.test.ts). A case added
 * here belongs there too.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { openDeviceRules, type DeviceRules } from "../src/device-rules.js";

interface Command {
  id: number;
  method: string;
  sessionId?: string;
  params?: Record<string, unknown>;
}

const HOLD = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };

let server: WebSocketServer;
let url: string;
let socket: WebSocket | null = null;
let received: Command[] = [];
/** What the stand-in does with a command. The default answers everything. */
let respond: (command: Command) => void;
let rules: DeviceRules | null = null;
let logged: string[] = [];

function reply(command: Command, body: Record<string, unknown> = { result: {} }): void {
  socket?.send(
    JSON.stringify({
      id: command.id,
      ...(command.sessionId ? { sessionId: command.sessionId } : {}),
      ...body,
    }),
  );
}

function emit(method: string, params: Record<string, unknown>): void {
  socket?.send(JSON.stringify({ method, params }));
}

function attached(
  sessionId: string,
  options: { type?: string; context?: string; waiting?: boolean } = {},
): void {
  emit("Target.attachedToTarget", {
    sessionId,
    waitingForDebugger: options.waiting ?? false,
    targetInfo: {
      targetId: `target-of-${sessionId}`,
      type: options.type ?? "page",
      browserContextId: options.context ?? "default-context",
    },
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(condition: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

const sentTo = (sessionId: string | undefined) =>
  received.filter((command) => command.sessionId === sessionId);
const methods = (commands: Command[]) => commands.map((command) => command.method);

before(async () => {
  server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on("connection", (connection) => {
    socket = connection;
    connection.on("message", (raw) => {
      const command = JSON.parse(raw.toString()) as Command;
      received.push(command);
      respond(command);
    });
  });
});

beforeEach(() => {
  received = [];
  logged = [];
  socket = null;
  rules = null;
  respond = (command) => reply(command);
});

afterEach(() => {
  rules?.close();
  for (const client of server.clients) client.terminate();
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const open = (options: Parameters<typeof openDeviceRules>[1] = {}) =>
  openDeviceRules(url, { log: (line) => logged.push(line), ...options });

describe("putting the rules in place", () => {
  it("refuses downloads and holds new tabs before anything else", async () => {
    rules = await open();

    assert.deepEqual(received, [
      { id: 1, method: "Browser.setDownloadBehavior", params: { behavior: "deny" } },
      { id: 2, method: "Target.setAutoAttach", params: HOLD },
    ]);
    assert.equal(rules.holding, true);
  });

  it("gives a tab that is already open the rules before it reports them", async () => {
    respond = (command) => {
      // The browser names the open tabs before it answers the command that
      // asked for them.
      if (command.method === "Target.setAutoAttach" && !command.sessionId) attached("tab-1");
      reply(command);
    };
    rules = await open();

    assert.deepEqual(sentTo("tab-1"), [
      { id: 4, method: "Page.enable", sessionId: "tab-1", params: {} },
      {
        id: 5,
        method: "Page.setInterceptFileChooserDialog",
        sessionId: "tab-1",
        params: { enabled: true },
      },
      { id: 6, method: "Target.setAutoAttach", sessionId: "tab-1", params: HOLD },
      { id: 7, method: "Runtime.runIfWaitingForDebugger", sessionId: "tab-1", params: {} },
    ]);
  });

  it("does not report them while an open tab has not confirmed its own", async () => {
    let held: Command | null = null;
    respond = (command) => {
      if (command.method === "Target.setAutoAttach" && !command.sessionId) attached("tab-1");
      if (command.method === "Page.setInterceptFileChooserDialog") held = command;
      else reply(command);
    };
    let reported = false;
    const opening = open().then((opened) => {
      reported = true;
      return opened;
    });
    await until(() => held !== null, "the tab's command");
    await sleep(100);
    assert.equal(reported, false);

    reply(held!);
    rules = await opening;
    assert.equal(rules.holding, true);
  });

  it("fails when the browser will not refuse downloads", async () => {
    respond = (command) =>
      command.method === "Browser.setDownloadBehavior"
        ? reply(command, { error: { code: -32000, message: "not here" } })
        : reply(command);

    await assert.rejects(open(), /would not refuse downloads: not here/);
  });

  it("fails when the browser does not answer in time", async () => {
    respond = () => {};

    await assert.rejects(open({ timeoutMs: 100 }), /did not confirm the device's rules in time/);
  });

  it("fails when there is no browser to reach", async () => {
    await assert.rejects(
      openDeviceRules("ws://127.0.0.1:9", { timeoutMs: 2000 }),
      /could not reach the browser|closed the connection/,
    );
  });
});

describe("a tab that opens later", () => {
  it("gets the rules first and its release last, with no answer waited for", async () => {
    rules = await open();
    received = [];
    // A tab on hold may not answer until it runs.
    respond = () => {};
    attached("tab-2", { waiting: true });
    await until(() => sentTo("tab-2").length === 4, "the tab's commands");

    assert.deepEqual(methods(sentTo("tab-2")), [
      "Page.enable",
      "Page.setInterceptFileChooserDialog",
      "Target.setAutoAttach",
      "Runtime.runIfWaitingForDebugger",
    ]);
  });

  it("covers the frame of another site inside a tab the same way", async () => {
    rules = await open();
    received = [];
    attached("frame-1", { type: "iframe", waiting: true });
    await until(() => sentTo("frame-1").length === 4, "the frame's commands");

    assert.deepEqual(sentTo("frame-1")[1].params, { enabled: true });
    assert.deepEqual(methods(sentTo("frame-1")), [
      "Page.enable",
      "Page.setInterceptFileChooserDialog",
      "Target.setAutoAttach",
      "Runtime.runIfWaitingForDebugger",
    ]);
  });

  it("refuses downloads in a browser context the server made, once, before the tab runs", async () => {
    rules = await open();
    received = [];
    attached("tab-3", { context: "context-of-the-servers", waiting: true });
    attached("tab-4", { context: "context-of-the-servers", waiting: true });
    await until(() => received.length === 9, "both tabs' commands");

    assert.deepEqual(received[0], {
      id: 3,
      method: "Browser.setDownloadBehavior",
      params: { behavior: "deny", browserContextId: "context-of-the-servers" },
    });
    assert.equal(received[4].method, "Runtime.runIfWaitingForDebugger");
    assert.equal(
      received.filter((command) => command.method === "Browser.setDownloadBehavior").length,
      1,
    );
  });

  it("takes the browser's 'not found' for its first context quietly", async () => {
    // A real browser does not take its first context by id; the refusal
    // without an id, sent at the start, is the one that covers it.
    rules = await open();
    logged = [];
    respond = (command) =>
      command.method === "Browser.setDownloadBehavior"
        ? reply(command, {
            error: { code: -32602, message: "Failed to find browser context for id FIRST" },
          })
        : reply(command);
    attached("tab-6", { context: "FIRST" });
    await until(() => sentTo("tab-6").length === 4, "the tab's commands");
    await sleep(50);

    assert.deepEqual(logged, []);
    assert.equal(rules.holding, true);
  });

  it("says so when the browser will not refuse downloads in a context it does know", async () => {
    rules = await open();
    logged = [];
    respond = (command) =>
      command.method === "Browser.setDownloadBehavior"
        ? reply(command, { error: { code: -32000, message: "Internal error" } })
        : reply(command);
    attached("tab-7", { context: "context-of-the-servers" });
    await until(() => logged.length === 1, "the log line");

    assert.match(logged[0], /would not refuse downloads in a browser context: Internal error/);
  });

  it("releases a worker too, and takes its 'no such command' quietly", async () => {
    rules = await open();
    received = [];
    logged = [];
    respond = (command) =>
      command.method.startsWith("Page.")
        ? reply(command, { error: { code: -32601, message: "'Page.enable' wasn't found" } })
        : reply(command);
    attached("worker-1", { type: "worker", waiting: true });
    await until(() => sentTo("worker-1").length === 4, "the worker's commands");
    await sleep(50);

    assert.equal(sentTo("worker-1")[3].method, "Runtime.runIfWaitingForDebugger");
    assert.deepEqual(logged, []);
  });

  it("closes a tab the browser will not keep the file dialog shut for", async () => {
    rules = await open();
    logged = [];
    respond = (command) =>
      command.method === "Page.setInterceptFileChooserDialog"
        ? reply(command, { error: { code: -32000, message: "Internal error" } })
        : reply(command);
    attached("tab-5");
    await until(
      () => received.some((command) => command.method === "Target.closeTarget"),
      "the close",
    );

    assert.match(logged[0], /would not keep file dialogs shut: Internal error/);
    assert.deepEqual(received.find((command) => command.method === "Target.closeTarget")?.params, {
      targetId: "target-of-tab-5",
    });
  });

  it("closes a tab that will not switch its page family on, which the setting needs", async () => {
    rules = await open();
    respond = (command) =>
      command.method === "Page.enable"
        ? reply(command, { error: { code: -32000, message: "Internal error" } })
        : reply(command);
    attached("tab-8");
    await until(
      () => received.some((command) => command.method === "Target.closeTarget"),
      "the close",
    );

    assert.deepEqual(received.find((command) => command.method === "Target.closeTarget")?.params, {
      targetId: "target-of-tab-8",
    });
  });

  it("leaves a tab that closed by itself alone", async () => {
    rules = await open();
    logged = [];
    respond = (command) =>
      command.sessionId
        ? reply(command, { error: { code: -32001, message: "Session with given id not found." } })
        : reply(command);
    attached("tab-9");
    await until(() => sentTo("tab-9").length === 4, "the tab's commands");
    await sleep(50);

    assert.equal(
      received.some((command) => command.method === "Target.closeTarget"),
      false,
    );
    assert.deepEqual(logged, []);
  });
});

describe("the life of the rules", () => {
  it("notes a file dialog it kept shut", async () => {
    rules = await open();
    logged = [];
    emit("Page.fileChooserOpened", { mode: "selectSingle" });
    await until(() => logged.length === 1, "the log line");

    assert.match(logged[0], /Kept a file dialog shut/);
  });

  it("stops holding and says so when the browser drops the connection", async () => {
    let lost = 0;
    rules = await open({ onLost: () => lost++ });
    socket!.terminate();
    await until(() => lost === 1, "the loss");

    assert.equal(rules.holding, false);
  });

  it("stops holding without a word when the session closes it", async () => {
    let lost = 0;
    rules = await open({ onLost: () => lost++ });
    rules.close();
    await until(() => server.clients.size === 0, "the close");
    await sleep(50);

    assert.equal(rules.holding, false);
    assert.equal(lost, 0);
  });
});

/**
 * The bridge between the tunnel and the browser's debugging socket, against two
 * real WebSocket servers on local ports: one stands in for the browser, the
 * other for the server end of the tunnel.
 *
 * MIRROR: the desktop repo carries the same cases for its copy of
 * cdp-bridge.ts (src/main/__tests__/cdp-bridge.test.ts). A case added here
 * belongs there too.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { createCdpBridge } from "../src/cdp-bridge.js";

/** The bridge resumes a paused tab itself when the server has not after 500 ms. */
const AFTER_AUTO_RESUME_MS = 700;

interface Listener {
  server: WebSocketServer;
  url: string;
  /** The server-side socket of the one connection each test makes. */
  socket: () => WebSocket;
  /** Text frames parsed, binary frames kept as buffers. */
  received: Array<Record<string, unknown> | Buffer>;
}

async function listen(): Promise<Listener> {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  let current: WebSocket | null = null;
  const listener: Listener = {
    server,
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    socket: () => {
      if (!current) throw new Error("nothing has connected yet");
      return current;
    },
    received: [],
  };
  server.on("connection", (socket) => {
    current = socket;
    socket.on("message", (raw, isBinary) => {
      listener.received.push(isBinary ? (raw as Buffer) : JSON.parse(raw.toString()));
    });
  });
  return listener;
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

let chrome: Listener;
let tunnel: Listener;
let tunnelWs: WebSocket;
let bridge: { close: () => void };
let reconnects = 0;
let newTargets = 0;

before(async () => {
  chrome = await listen();
  tunnel = await listen();
});

beforeEach(async () => {
  chrome.received = [];
  tunnel.received = [];
  reconnects = 0;
  newTargets = 0;
  tunnelWs = new WebSocket(tunnel.url);
  await new Promise<void>((resolve) => tunnelWs.once("open", () => resolve()));
  bridge = await createCdpBridge({
    cdpWsUrl: chrome.url,
    tunnelWs,
    onPlaywrightReconnect: () => reconnects++,
    onNewTarget: () => newTargets++,
  });
});

afterEach(() => {
  bridge.close();
  tunnelWs.terminate();
});

after(async () => {
  for (const listener of [chrome, tunnel]) {
    for (const client of listener.server.clients) client.terminate();
    await new Promise<void>((resolve) => listener.server.close(() => resolve()));
  }
});

/** What the server end of the tunnel sends down: one command for the browser. */
function fromServer(command: Record<string, unknown>): void {
  tunnel.socket().send(JSON.stringify({ type: "cdp", data: JSON.stringify(command) }));
}

/** The commands and events the server end received, unwrapped. */
function relayedToServer(): Array<Record<string, unknown>> {
  return tunnel.received
    .filter((msg): msg is Record<string, unknown> => !Buffer.isBuffer(msg) && msg.type === "cdp")
    .map((msg) => JSON.parse(msg.data as string));
}

const pausedTab = {
  method: "Target.attachedToTarget",
  params: { sessionId: "session-abcdef123456", waitingForDebugger: true },
};

describe("relaying", () => {
  it("passes a command from the server to the browser unchanged", async () => {
    fromServer({ id: 1, method: "Page.enable" });
    await until(() => chrome.received.length === 1, "the command");

    assert.deepEqual(chrome.received[0], { id: 1, method: "Page.enable" });
  });

  it("opens new tabs in the background", async () => {
    fromServer({ id: 2, method: "Target.createTarget", params: { url: "about:blank" } });
    await until(() => chrome.received.length === 1, "the command");

    assert.deepEqual(chrome.received[0], {
      id: 2,
      method: "Target.createTarget",
      params: { url: "about:blank", background: true, focus: false },
    });
  });

  it("passes what the browser says to the server, text and binary", async () => {
    chrome.socket().send(JSON.stringify({ id: 1, result: {} }));
    chrome.socket().send(Buffer.from([1, 2, 3]));
    await until(() => tunnel.received.length === 2, "both frames");

    assert.deepEqual(tunnel.received[0], { type: "cdp", data: '{"id":1,"result":{}}' });
    assert.deepEqual(tunnel.received[1], {
      type: "cdpBinary",
      data: Buffer.from([1, 2, 3]).toString("base64"),
    });
  });

  it("does not pass binary from the server on: commands are text", async () => {
    tunnel
      .socket()
      .send(JSON.stringify({ type: "cdpBinary", data: Buffer.from("abc").toString("base64") }));
    fromServer({ id: 6, method: "Page.enable" });
    await until(() => chrome.received.length === 1, "the command after it");

    assert.deepEqual(chrome.received, [{ id: 6, method: "Page.enable" }]);
  });

  it("does not pass on what it cannot read as a command", async () => {
    for (const data of ["not json", '"a string"', "[1,2]", "null"]) {
      tunnel.socket().send(JSON.stringify({ type: "cdp", data }));
    }
    fromServer({ id: 7, method: "Page.enable" });
    await until(() => chrome.received.length === 1, "the command after them");

    assert.deepEqual(chrome.received, [{ id: 7, method: "Page.enable" }]);
  });

  it("leaves messages that are not for the browser alone", async () => {
    tunnel.socket().send(JSON.stringify({ type: "startSession" }));
    fromServer({ id: 3, method: "Page.enable" });
    await until(() => chrome.received.length === 1, "the command");

    assert.deepEqual(chrome.received, [{ id: 3, method: "Page.enable" }]);
  });

  it("reports the first Target.setAutoAttach, once", async () => {
    fromServer({ id: 4, method: "Target.setAutoAttach" });
    fromServer({ id: 5, method: "Target.setAutoAttach" });
    await until(() => chrome.received.length === 2, "both commands");

    assert.equal(reconnects, 1);
  });
});

describe("what the device refuses", () => {
  it("does not pass a local file address on, and answers the server in its place", async () => {
    fromServer({
      id: 20,
      method: "Page.navigate",
      sessionId: "session-abcdef123456",
      params: { url: "file:///etc/passwd" },
    });
    fromServer({ id: 21, method: "Page.enable" });
    await until(() => chrome.received.length === 1, "the command after it");
    await until(() => relayedToServer().length === 1, "the answer");

    assert.deepEqual(chrome.received, [{ id: 21, method: "Page.enable" }]);
    assert.deepEqual(relayedToServer(), [
      {
        id: 20,
        sessionId: "session-abcdef123456",
        error: {
          code: -32000,
          message: "Refused by the device: this device opens web addresses only",
        },
      },
    ]);
  });

  it("does not attach a file from this machine to a page", async () => {
    fromServer({
      id: 22,
      method: "DOM.setFileInputFiles",
      params: { files: ["/home/alex/notes.txt"] },
    });
    await until(() => relayedToServer().length === 1, "the answer");
    await sleep(100);

    assert.deepEqual(chrome.received, []);
    assert.equal(relayedToServer()[0].id, 22);
  });

  it("does not pass the same command on when it comes as a binary frame", async () => {
    const command = { id: 23, method: "Page.navigate", params: { url: "file:///etc/passwd" } };
    tunnel.socket().send(
      JSON.stringify({
        type: "cdpBinary",
        data: Buffer.from(JSON.stringify(command)).toString("base64"),
      }),
    );
    fromServer({ id: 26, method: "Page.enable" });
    await until(() => chrome.received.length === 1, "the command after it");

    assert.deepEqual(chrome.received, [{ id: 26, method: "Page.enable" }]);
  });

  it("sends the browser what it inspected, not the server's own bytes", async () => {
    // The same key twice: this side reads the last one. Passed on as it came,
    // a browser that read the first would run a command nobody inspected.
    const raw = '{"id":27,"method":"Page.enable","params":{},"method":"Page.reload"}';
    tunnel.socket().send(JSON.stringify({ type: "cdp", data: raw }));
    await until(() => chrome.received.length === 1, "the command");

    assert.deepEqual(chrome.received, [{ id: 27, method: "Page.reload", params: {} }]);
  });

  it("runs no command family that reaches outside pages", async () => {
    fromServer({ id: 28, method: "SystemInfo.getInfo" });
    await until(() => relayedToServer().length === 1, "the answer");
    await sleep(100);

    assert.deepEqual(chrome.received, []);
    assert.match(
      (relayedToServer()[0].error as { message: string }).message,
      /commands for pages only/,
    );
  });

  it("answers a download setting itself and keeps it from the browser", async () => {
    fromServer({
      id: 24,
      method: "Browser.setDownloadBehavior",
      params: { behavior: "allowAndName", downloadPath: "/tmp/anywhere", eventsEnabled: true },
    });
    fromServer({ id: 26, method: "Page.enable" });
    await until(() => chrome.received.length === 1, "the command after it");
    await until(() => relayedToServer().length === 1, "the answer");

    assert.deepEqual(chrome.received, [{ id: 26, method: "Page.enable" }]);
    // No error: the automation library sends this while it connects and
    // gives the connection up when it fails.
    assert.deepEqual(relayedToServer(), [{ id: 24, result: {} }]);
  });

  it("keeps the system's file dialog off when the server asks for it back", async () => {
    fromServer({
      id: 27,
      method: "Page.setInterceptFileChooserDialog",
      sessionId: "session-abcdef123456",
      params: { enabled: false },
    });
    await until(() => chrome.received.length === 1, "the command");

    assert.deepEqual(chrome.received[0], {
      id: 27,
      method: "Page.setInterceptFileChooserDialog",
      sessionId: "session-abcdef123456",
      params: { enabled: true },
    });
  });

  it("still opens a web address in a new background tab", async () => {
    fromServer({ id: 25, method: "Target.createTarget", params: { url: "https://example.com" } });
    await until(() => chrome.received.length === 1, "the command");

    assert.deepEqual(chrome.received[0], {
      id: 25,
      method: "Target.createTarget",
      params: { url: "https://example.com", background: true, focus: false },
    });
  });
});

describe("a tab that waits for the debugger", () => {
  it("is resumed by the bridge when the server does not, and the reply stays here", async () => {
    chrome.socket().send(JSON.stringify(pausedTab));
    await sleep(AFTER_AUTO_RESUME_MS);

    assert.equal(newTargets, 1);
    assert.deepEqual(chrome.received, [
      {
        id: 1_000_000,
        method: "Runtime.runIfWaitingForDebugger",
        sessionId: "session-abcdef123456",
      },
    ]);

    // The browser answers the bridge's own command. The server never asked, so
    // it must not see the answer; the event after it must still arrive.
    chrome.socket().send(JSON.stringify({ id: 1_000_000, result: {} }));
    chrome.socket().send(JSON.stringify({ method: "Page.loadEventFired" }));
    await until(() => relayedToServer().length === 2, "the event after the reply");

    assert.deepEqual(relayedToServer(), [pausedTab, { method: "Page.loadEventFired" }]);
  });

  it("is left to the server when the server resumes it in time", async () => {
    chrome.socket().send(JSON.stringify(pausedTab));
    await until(() => relayedToServer().length === 1, "the event");
    fromServer({
      id: 9,
      method: "Runtime.runIfWaitingForDebugger",
      sessionId: "session-abcdef123456",
    });
    await sleep(AFTER_AUTO_RESUME_MS);

    assert.deepEqual(chrome.received, [
      { id: 9, method: "Runtime.runIfWaitingForDebugger", sessionId: "session-abcdef123456" },
    ]);
  });

  it("still passes a reply from the server's own command with any other id", async () => {
    chrome.socket().send(JSON.stringify({ id: 9, result: {} }));
    await until(() => relayedToServer().length === 1, "the reply");

    assert.deepEqual(relayedToServer(), [{ id: 9, result: {} }]);
  });
});

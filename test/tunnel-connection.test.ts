/**
 * The tunnel's connection lifecycle against a real WebSocket server on a local
 * port: the auth handshake, ping and pong, and which closes are followed by a
 * reconnect.
 *
 * MIRROR: the desktop repo carries the same cases for its copy of
 * tunnel-connection.ts (src/main/__tests__/tunnel-connection.test.ts). A case
 * added here belongs there too.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import {
  TunnelConnection,
  type DisconnectInfo,
  type TunnelStatus,
} from "../src/tunnel-connection.js";

/** The first reconnect waits one second; this is a little longer. */
const AFTER_FIRST_RECONNECT_MS = 1400;

interface ServerSide {
  socket: WebSocket;
  received: Array<Record<string, unknown>>;
}

let server: WebSocketServer;
let url: string;
let sessions: ServerSide[] = [];
let onSession: ((session: ServerSide) => void) | null = null;
let connection: TunnelConnection | null = null;

before(async () => {
  server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on("connection", (socket) => {
    const session: ServerSide = { socket, received: [] };
    socket.on("message", (raw) => session.received.push(JSON.parse(raw.toString())));
    sessions.push(session);
    onSession?.(session);
  });
});

afterEach(() => {
  connection?.disconnect();
  connection = null;
  for (const session of sessions) session.socket.terminate();
  sessions = [];
  onSession = null;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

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

interface Observed {
  statuses: TunnelStatus[];
  disconnects: DisconnectInfo[];
  messages: Array<{ type: string }>;
  authOk: number;
  log: string[];
}

function connect(options: { autoReconnect?: boolean } = {}): Observed {
  const observed: Observed = { statuses: [], disconnects: [], messages: [], authOk: 0, log: [] };
  connection = new TunnelConnection({
    serverUrl: url,
    auth: { token: "device-key", version: "9.9.9" },
    onAuthOk: () => observed.authOk++,
    onMessage: (msg) => observed.messages.push(msg),
    onDisconnect: (info) => observed.disconnects.push(info),
    onStatusChange: (status) => observed.statuses.push(status),
    log: (line) => observed.log.push(line),
    ...options,
  });
  connection.connect();
  return observed;
}

/** Connect and have the server accept the key. */
async function connected(options: { autoReconnect?: boolean } = {}): Promise<Observed> {
  onSession = (session) => {
    session.socket.once("message", () => session.socket.send(JSON.stringify({ type: "authOk" })));
  };
  const observed = connect(options);
  await until(() => observed.authOk === 1, "authOk");
  return observed;
}

describe("the handshake", () => {
  it("sends the key and the version first, and is connected once the server accepts", async () => {
    const observed = await connected();

    assert.deepEqual(sessions[0].received[0], {
      type: "auth",
      token: "device-key",
      version: "9.9.9",
    });
    assert.deepEqual(observed.statuses, ["connecting", "authenticating", "connected"]);
    assert.equal(connection?.isOpen, true);
  });

  it("answers a ping with a pong and keeps it from the application", async () => {
    const observed = await connected();

    sessions[0].socket.send(JSON.stringify({ type: "ping" }));
    await until(() => sessions[0].received.some((msg) => msg.type === "pong"), "pong");

    assert.deepEqual(observed.messages, []);
  });

  it("hands every other message to the application", async () => {
    const observed = await connected();

    sessions[0].socket.send(JSON.stringify({ type: "startSession", runId: 7 }));
    await until(() => observed.messages.length === 1, "the message");

    assert.deepEqual(observed.messages[0], { type: "startSession", runId: 7 });
  });

  it("survives a message that is not JSON", async () => {
    const observed = await connected();

    sessions[0].socket.send("not json");
    sessions[0].socket.send(JSON.stringify({ type: "after" }));
    await until(() => observed.messages.length === 1, "the next message");

    assert.equal(
      observed.log.some((line) => line.startsWith("Invalid message from server")),
      true,
    );
  });
});

describe("after a close", () => {
  it("does not come back when the server refuses the key (4004)", async () => {
    onSession = (session) => {
      session.socket.once("message", () => {
        session.socket.send(JSON.stringify({ type: "authFail", error: "Invalid device key" }));
        session.socket.close(4004, "Invalid device key");
      });
    };
    const observed = connect();
    await until(() => observed.disconnects.length === 1, "the close");
    await sleep(AFTER_FIRST_RECONNECT_MS);

    assert.equal(sessions.length, 1);
    assert.deepEqual(observed.disconnects[0], {
      code: 4004,
      reason: "Invalid device key",
      wasConnected: false,
    });
    assert.equal(observed.statuses.at(-1), "disconnected");
  });

  it("comes back when the server says to try again (1013)", async () => {
    let refused = false;
    onSession = (session) => {
      session.socket.once("message", () => {
        if (!refused) {
          refused = true;
          session.socket.close(1013, "Try again");
        } else {
          session.socket.send(JSON.stringify({ type: "authOk" }));
        }
      });
    };
    const observed = connect();
    await until(() => observed.authOk === 1, "the second attempt", 4000);

    assert.equal(sessions.length, 2);
    assert.equal(observed.disconnects[0].code, 1013);
    assert.equal(observed.statuses.includes("reconnecting"), true);
    assert.equal(observed.statuses.at(-1), "connected");
  });

  it("comes back when an established connection drops, and says it was connected", async () => {
    const observed = await connected();

    sessions[0].socket.terminate();
    await until(() => sessions.length === 2, "the reconnect", 4000);

    assert.equal(observed.disconnects[0].wasConnected, true);
  });

  it("stays away when reconnecting is switched off", async () => {
    const observed = await connected({ autoReconnect: false });

    sessions[0].socket.close(1001, "Going away");
    await until(() => observed.disconnects.length === 1, "the close");
    await sleep(AFTER_FIRST_RECONNECT_MS);

    assert.equal(sessions.length, 1);
  });

  it("stays away after disconnect(), and drops what is sent afterwards", async () => {
    const observed = await connected();

    connection?.disconnect();
    connection?.send({ type: "late" });
    await sleep(AFTER_FIRST_RECONNECT_MS);

    assert.equal(sessions.length, 1);
    assert.equal(observed.statuses.at(-1), "disconnected");
    assert.equal(connection?.isOpen, false);
    assert.equal(
      sessions[0].received.some((msg) => msg.type === "late"),
      false,
    );
  });

  it("can be disconnected while it is still connecting", async () => {
    // The socket's own error for this ("closed before the connection was
    // established") once had no listener left and was thrown: the test runner
    // reports that as a failure, the app as a crash.
    const thrown: unknown[] = [];
    const record = (err: unknown) => thrown.push(err);
    process.on("uncaughtException", record);
    try {
      const observed = connect();
      connection?.disconnect();
      await sleep(200);

      assert.deepEqual(thrown, []);
      assert.equal(observed.statuses.at(-1), "disconnected");
    } finally {
      process.off("uncaughtException", record);
    }
  });
});

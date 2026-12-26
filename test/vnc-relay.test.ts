/** The live view's line to the screen can always be cut, also after a quick reconnect. */

import assert from "node:assert/strict";
import net from "node:net";
import { after, before, it } from "node:test";
import type { ClientMessage } from "../src/protocol.js";

const screens: net.Socket[] = [];
let server: net.Server;
let relay: typeof import("../src/vnc-relay.js");

before(async () => {
  server = net.createServer((socket) => {
    socket.on("error", () => {});
    screens.push(socket);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  process.env.SJS_VNC_PORT = String((server.address() as net.AddressInfo).port);
  relay = await import("../src/vnc-relay.js");
});

after(() => {
  relay.stopVncRelay();
  for (const screen of screens) screen.destroy();
  server.close();
});

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(done());
}

it("cuts the view that replaced another", async () => {
  const sent: ClientMessage[] = [];
  const ready = () => sent.filter((msg) => msg.type === "vncReady").length;
  relay.startVncRelay((msg) => sent.push(msg));
  await until(() => ready() === 1);
  relay.startVncRelay((msg) => sent.push(msg));
  await until(() => ready() === 2 && screens.length === 2);
  // The first one's "close" has come in by now.
  await until(() => screens[0].destroyed);
  await new Promise((r) => setTimeout(r, 20));

  relay.stopVncRelay();
  await until(() => screens[1].destroyed);
  assert.equal(sent.filter((msg) => msg.type === "vncData").length, 0);
});

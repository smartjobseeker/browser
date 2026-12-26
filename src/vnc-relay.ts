/**
 * VNC relay for sjs-browser.
 *
 * Opens a TCP connection to the local x11vnc server and relays
 * raw RFB frames bidirectionally through the channel WebSocket.
 */

import net from "net";
import type { ClientMessage } from "./protocol.js";

const VNC_HOST = "127.0.0.1";
const VNC_PORT = parseInt(process.env.SJS_VNC_PORT || "5900", 10);

let vncSocket: net.Socket | null = null;

function log(message: string): void {
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`[${ts}] [VNC] ${message}`);
}

export function startVncRelay(send: (msg: ClientMessage) => void): void {
  if (vncSocket) {
    log("Closing existing VNC connection before starting new relay");
    vncSocket.destroy();
    vncSocket = null;
  }

  log(`Connecting to VNC at ${VNC_HOST}:${VNC_PORT}...`);

  const socket = net.createConnection({ host: VNC_HOST, port: VNC_PORT });
  vncSocket = socket;
  // A socket that was replaced or stopped still sends events for a moment. They
  // are not about the relay any more: its late "close" used to clear the socket
  // that came after it, which nothing could stop from then on.
  const isCurrent = () => vncSocket === socket;

  socket.on("connect", () => {
    if (!isCurrent()) return;
    log("Connected to VNC server");
    send({ type: "vncReady" });
  });

  socket.on("data", (chunk: Buffer) => {
    if (isCurrent()) send({ type: "vncData", data: chunk.toString("base64") });
  });

  socket.on("error", (err) => {
    if (!isCurrent()) return;
    log(`VNC connection error: ${err.message}`);
    send({ type: "vncError", error: err.message });
    vncSocket = null;
  });

  socket.on("close", () => {
    if (!isCurrent()) return;
    log("VNC connection closed");
    vncSocket = null;
  });
}

export function handleVncData(base64Data: string): void {
  if (vncSocket && !vncSocket.destroyed) {
    vncSocket.write(Buffer.from(base64Data, "base64"));
  }
}

export function stopVncRelay(): void {
  if (vncSocket) {
    log("Stopping VNC relay");
    vncSocket.destroy();
    vncSocket = null;
  }
}

/**
 * Mouse and keyboard events passed on from the live view.
 */
import WebSocket from "ws";
import { log } from "./log.js";
import { fetchPageTarget } from "./cdp.js";

// Cached CDP WebSocket for raw input — avoid opening a new connection per
// event during interactive VNC mouse/key forwarding. Kept separate from
// the per-call WS used by withDirectPageCdp (commands like clickAt /
// typeText); raw input doesn't span page navigations so the staleness
// problem that broke the persistent shared WS doesn't apply here.
let rawInputCdpWs: WebSocket | null = null;
let rawInputMsgId = 1;
let rawInputIdleTimer: ReturnType<typeof setTimeout> | null = null;
const RAW_INPUT_IDLE_MS = 30_000;

function resetRawInputIdleTimer() {
  if (rawInputIdleTimer) clearTimeout(rawInputIdleTimer);
  rawInputIdleTimer = setTimeout(() => {
    if (rawInputCdpWs && rawInputCdpWs.readyState === WebSocket.OPEN) {
      rawInputCdpWs.close();
    }
    rawInputCdpWs = null;
    rawInputMsgId = 1;
  }, RAW_INPUT_IDLE_MS);
}

async function getRawInputCdpWs(): Promise<WebSocket> {
  if (rawInputCdpWs && rawInputCdpWs.readyState === WebSocket.OPEN) {
    resetRawInputIdleTimer();
    return rawInputCdpWs;
  }

  const { webSocketDebuggerUrl } = await fetchPageTarget();

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(webSocketDebuggerUrl);
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error("CDP connect timeout"));
    }, 5_000);
    ws.on("open", () => {
      clearTimeout(timeout);
      rawInputCdpWs = ws;
      rawInputMsgId = 1;
      resetRawInputIdleTimer();
      resolve(ws);
    });
    ws.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
    ws.on("close", () => {
      if (rawInputCdpWs === ws) rawInputCdpWs = null;
    });
  });
}

function sendCdpInput(method: string, params: Record<string, unknown>) {
  getRawInputCdpWs()
    .then((ws) => {
      ws.send(JSON.stringify({ id: rawInputMsgId++, method, params }));
    })
    .catch((err) => {
      log(
        `ERROR: sendCdpInput(${method}) failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
}

const CDP_BUTTON_MAP: Record<string, string> = { left: "left", right: "right", middle: "middle" };

export async function handleRawMouseEvent(msg: {
  x: number;
  y: number;
  eventType: "mousePressed" | "mouseReleased" | "mouseMoved";
  button?: "left" | "right" | "middle";
  clickCount?: number;
  modifiers?: number;
}): Promise<void> {
  const params: Record<string, unknown> = { type: msg.eventType, x: msg.x, y: msg.y };
  if (msg.button) params.button = CDP_BUTTON_MAP[msg.button] || "left";
  if (msg.clickCount) params.clickCount = msg.clickCount;
  if (msg.modifiers) params.modifiers = msg.modifiers;
  sendCdpInput("Input.dispatchMouseEvent", params);
}

export async function handleRawScrollEvent(msg: {
  x: number;
  y: number;
  deltaX: number;
  deltaY: number;
}): Promise<void> {
  sendCdpInput("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: msg.x,
    y: msg.y,
    deltaX: msg.deltaX,
    deltaY: msg.deltaY,
  });
}

export async function handleRawKeyEvent(msg: {
  eventType: "keyDown" | "keyUp";
  key: string;
  code: string;
  text?: string;
  modifiers?: number;
}): Promise<void> {
  const params: Record<string, unknown> = { type: msg.eventType, key: msg.key, code: msg.code };
  if (msg.text) params.text = msg.text;
  if (msg.modifiers) params.modifiers = msg.modifiers;
  sendCdpInput("Input.dispatchKeyEvent", params);
}

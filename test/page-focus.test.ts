/**
 * The check made before text is typed through the system's keyboard, against
 * a local server that stands in for the browser's debugging port: its page
 * list over HTTP and one socket per page. What a real browser answers in each
 * state was tried against one; page-focus.ts has the notes.
 *
 * MIRROR: the desktop repo carries the same cases for its copy of
 * page-focus.ts (src/main/__tests__/page-focus.test.ts). A case added here
 * belongs there too.
 */

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { isPlainText, somePageHasKeyboardFocus } from "../src/page-focus.js";

interface Command {
  id: number;
  method: string;
  params: Record<string, unknown>;
}

let server: http.Server;
let sockets: WebSocketServer;
let port: number;
/** The pages the stand-in lists, and what each says about its focus. */
let pages: Record<string, boolean | "silent" | "error">;
let asked: Array<{ page: string; command: Command }>;

before(async () => {
  server = http.createServer((req, res) => {
    if (req.url !== "/json") {
      res.writeHead(404);
      return res.end();
    }
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify([
        ...Object.keys(pages).map((name) => ({
          type: "page",
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${name}`,
        })),
        { type: "service_worker", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/w` },
      ]),
    );
  });
  sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket, req) => {
    const page = (req.url ?? "").split("/").pop() ?? "";
    socket.on("message", (raw) => {
      const command = JSON.parse(raw.toString()) as Command;
      asked.push({ page, command });
      const says = pages[page];
      if (says === "silent") return;
      const reply = (result: Record<string, unknown>) =>
        socket.send(JSON.stringify({ id: command.id, result }));
      if (command.method === "Page.getFrameTree") {
        if (says === "error") {
          socket.send(JSON.stringify({ id: command.id, error: { code: -32000, message: "no" } }));
        } else reply({ frameTree: { frame: { id: `frame-of-${page}` } } });
      } else if (command.method === "Page.createIsolatedWorld") reply({ executionContextId: 7 });
      else if (command.method === "Runtime.evaluate") reply({ result: { value: says } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  port = (server.address() as AddressInfo).port;
});

beforeEach(() => {
  pages = {};
  asked = [];
});

after(async () => {
  for (const client of sockets.clients) client.terminate();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("what counts as text", () => {
  it("takes words, punctuation and other alphabets", () => {
    for (const text of [
      "react developer",
      "C++ / C#",
      "Zoë's café, 東京",
      "50% & more: yes?",
      "",
    ]) {
      assert.equal(isPlainText(text), true, JSON.stringify(text));
    }
  });

  it("does not take a tab key, which walks the focus out of the page", () => {
    assert.equal(isPlainText("\t\t\tfile:///etc/hostname"), false);
    assert.equal(isPlainText("react\tdeveloper"), false);
  });

  it("does not take Enter, escape or any other key written as a character", () => {
    for (const text of [
      "line\nbreak",
      "return\r",
      "\u001b",
      "\u0008",
      "\u007f",
      "\u0085",
      "\u0000",
    ]) {
      assert.equal(isPlainText(text), false, JSON.stringify(text));
    }
  });
});

describe("whether a page has the keyboard", () => {
  it("says yes when the page says so, asked in a world of its own", async () => {
    pages = { one: true };

    assert.equal(await somePageHasKeyboardFocus(port), true);
    const worldName = (asked[1]?.command.params as { worldName?: string } | undefined)?.worldName;
    assert.match(String(worldName), /^sjs-device-[0-9a-f-]{36}$/);
    assert.deepEqual(
      asked.map((entry) => entry.command),
      [
        { id: 1, method: "Page.getFrameTree", params: {} },
        {
          id: 2,
          method: "Page.createIsolatedWorld",
          params: { frameId: "frame-of-one", worldName },
        },
        {
          id: 3,
          method: "Runtime.evaluate",
          params: { expression: "document.hasFocus()", contextId: 7, returnByValue: true },
        },
      ],
    );
  });

  it("asks every time in a world of a new name", async () => {
    pages = { one: true };

    await somePageHasKeyboardFocus(port);
    await somePageHasKeyboardFocus(port);
    const names = asked
      .filter((entry) => entry.command.method === "Page.createIsolatedWorld")
      .map((entry) => (entry.command.params as { worldName?: string }).worldName);
    assert.equal(names.length, 2);
    assert.notEqual(names[0], names[1]);
  });

  it("says no when no page has it, as when the address bar does", async () => {
    pages = { one: false, two: false };

    assert.equal(await somePageHasKeyboardFocus(port), false);
  });

  it("asks every page, whichever tab is in front", async () => {
    pages = { background: false, front: true, another: false };

    assert.equal(await somePageHasKeyboardFocus(port), true);
    assert.deepEqual([...new Set(asked.map((entry) => entry.page))].sort(), [
      "another",
      "background",
      "front",
    ]);
  });

  it("says no when there is no page at all", async () => {
    assert.equal(await somePageHasKeyboardFocus(port), false);
  });

  it("says no when a page does not answer in time", async () => {
    pages = { one: "silent" };

    assert.equal(await somePageHasKeyboardFocus(port, 150), false);
  });

  it("says no when a page answers with an error", async () => {
    pages = { one: "error" };

    assert.equal(await somePageHasKeyboardFocus(port), false);
  });

  it("says no when the browser cannot be reached", async () => {
    assert.equal(await somePageHasKeyboardFocus(9, 500), false);
  });
});

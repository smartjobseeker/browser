/**
 * The server hands the browser to a person once the device says Chrome is on
 * their profile, so the device must not say so when it isn't.
 */

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { clipboardFor } from "../src/browser/clipboard.js";
import { handleOpenProfile } from "../src/browser/session.js";
import { state } from "../src/browser/state.js";
import type { TunnelConnection } from "../src/tunnel-connection.js";

const sent: { type: string }[] = [];
const replies = () => sent.filter((msg) => msg.type === "openProfileResponse");

function connected(): void {
  state.conn = {
    isOpen: true,
    send: (msg: { type: string }) => sent.push(msg),
  } as unknown as TunnelConnection;
}

afterEach(() => {
  sent.length = 0;
  state.conn = null;
  state.currentCdpBridge = null;
});

describe("handleOpenProfile", () => {
  it("refuses while an import runs in the browser", async () => {
    connected();
    state.currentCdpBridge = { close: () => assert.fail("the import's line was closed") };
    await handleOpenProfile("r1", 7);
    assert.deepEqual(replies(), [
      {
        type: "openProfileResponse",
        requestId: "r1",
        success: false,
        error: "An import is running in this browser",
      },
    ]);
  });
});

describe("clipboardFor", () => {
  it("empties the clipboard for another account, and again after a failure", async () => {
    await assert.rejects(clipboardFor(1, "false"), /ended with 1/);
    await assert.rejects(clipboardFor(1, "false"), /ended with 1/);
    await clipboardFor(1, "true");
    // Still theirs: nothing is emptied, so what would fail is not run.
    await clipboardFor(1, "false");
    await assert.rejects(clipboardFor(2, "false"), /ended with 1/);
    await assert.rejects(clipboardFor(1, "false"), /ended with 1/);
  });

  it("goes on where the image has no clipboard tool", async () => {
    await clipboardFor("idle", "no-such-clipboard-tool");
  });
});

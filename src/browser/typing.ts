/**
 * Typing and clearing a field.
 */
import { spawn } from "child_process";
import { isPlainText, somePageHasKeyboardFocus } from "../page-focus.js";
import { log } from "./log.js";
import { withDirectPageCdp, CDP_PORT } from "./cdp.js";

/**
 * Type a single character via xdotool: real X11 keypress events, the same
 * ones manual keyboard input (or a VNC keystroke) produces. CDP
 * Input.dispatchKeyEvent is the fallback (see handleTypeText).
 */
function typeCharViaXdotool(ch: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn("xdotool", ["type", "--delay", "0", "--", ch], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    proc.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    proc.on("error", (err) => reject(err));
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`xdotool exit ${code}: ${stderr.trim()}`));
    });
  });
}

/**
 * Clear the focused input via xdotool select-all + delete (real X11 events).
 * Linux-only — this image is Ubuntu. Falls back to CDP if xdotool fails.
 */
export async function handleClearInput(): Promise<void> {
  if (process.platform === "linux") {
    try {
      await new Promise<void>((resolve, reject) => {
        const proc = spawn("xdotool", ["key", "ctrl+a", "BackSpace"], {
          stdio: ["ignore", "ignore", "pipe"],
        });
        let stderr = "";
        proc.stderr?.on("data", (d) => {
          stderr += d.toString();
        });
        proc.on("error", reject);
        proc.on("close", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`xdotool exit ${code}: ${stderr.trim()}`));
        });
      });
      log("Cleared input via xdotool");
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`xdotool clearInput failed (${msg}), falling back to CDP`);
    }
  }

  await withDirectPageCdp("clearInput", 30_000, async (pageWs, nextId) => {
    const sendKey = (eventType: string, key: string, code: string, modifiers = 0) => {
      pageWs.send(
        JSON.stringify({
          id: nextId(),
          method: "Input.dispatchKeyEvent",
          params: { type: eventType, key, code, modifiers },
        }),
      );
    };
    sendKey("keyDown", "a", "KeyA", 2);
    sendKey("keyUp", "a", "KeyA", 2);
    await new Promise((r) => setTimeout(r, 50));
    sendKey("keyDown", "Backspace", "Backspace");
    sendKey("keyUp", "Backspace", "Backspace");
  });
  log("Cleared input via CDP");
}

function pressKeyViaXdotool(key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn("xdotool", ["key", key], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`xdotool exit ${code}: ${stderr.trim()}`));
    });
  });
}

/**
 * Enter delivered to the page through the browser, for when no page has the
 * keyboard at the moment Enter is due (page-focus.ts).
 */
async function pressEnterThroughBrowser(): Promise<void> {
  await withDirectPageCdp("typeText", 10_000, async (pageWs, nextId) => {
    pageWs.send(
      JSON.stringify({
        id: nextId(),
        method: "Input.dispatchKeyEvent",
        params: { type: "keyDown", key: "Enter", code: "Enter", text: "\r" },
      }),
    );
    pageWs.send(
      JSON.stringify({
        id: nextId(),
        method: "Input.dispatchKeyEvent",
        params: { type: "keyUp", key: "Enter", code: "Enter" },
      }),
    );
  });
}

export async function handleTypeText(
  text: string,
  charDelayMs: number,
  submitAfter = false,
): Promise<void> {
  // The system gives typed text to whatever has the keyboard, and in the
  // address bar text is an address (page-focus.ts). Through xdotool only
  // when the text is text and a page has the keyboard.
  let viaKeyboard = process.platform === "linux";
  if (viaKeyboard && !isPlainText(text)) {
    log("The text holds a control character, typing via CDP");
    viaKeyboard = false;
  }
  if (viaKeyboard && !(await somePageHasKeyboardFocus(CDP_PORT))) {
    log("No page has the keyboard focus, typing via CDP");
    viaKeyboard = false;
  }

  // Linux container — prefer xdotool for real X11 keypress events
  if (viaKeyboard) {
    try {
      for (const ch of text) {
        await typeCharViaXdotool(ch);
        if (charDelayMs > 0) {
          const variance = charDelayMs * 0.4;
          const delay = charDelayMs + (Math.random() * 2 - 1) * variance;
          await new Promise((r) => setTimeout(r, Math.max(8, delay)));
        }
      }
      if (submitAfter) {
        if (text) await new Promise((r) => setTimeout(r, 80 + Math.random() * 60));
        // Asked again: Enter is what opens an address, should the focus
        // have left the page while the text was typed.
        if (await somePageHasKeyboardFocus(CDP_PORT)) await pressKeyViaXdotool("Return");
        else {
          log("No page has the keyboard focus, Enter via CDP");
          await pressEnterThroughBrowser();
        }
      }
      log(
        `Typed ${text.length} chars via xdotool${submitAfter ? " + Enter" : ""} (${charDelayMs}ms/char)`,
      );
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`xdotool typing failed (${msg}), falling back to CDP`);
    }
  }

  await withDirectPageCdp("typeText", 30_000, async (pageWs, nextId) => {
    for (const char of text) {
      pageWs.send(
        JSON.stringify({
          id: nextId(),
          method: "Input.dispatchKeyEvent",
          params: { type: "keyDown", text: char, key: char, code: "" },
        }),
      );
      pageWs.send(
        JSON.stringify({
          id: nextId(),
          method: "Input.dispatchKeyEvent",
          params: { type: "keyUp", key: char, code: "" },
        }),
      );

      if (charDelayMs > 0) {
        const variance = charDelayMs * 0.4;
        const delay = charDelayMs + (Math.random() * 2 - 1) * variance;
        await new Promise((r) => setTimeout(r, Math.max(8, delay)));
      }
    }
    if (submitAfter) {
      pageWs.send(
        JSON.stringify({
          id: nextId(),
          method: "Input.dispatchKeyEvent",
          params: { type: "keyDown", key: "Enter", code: "Enter", text: "\r" },
        }),
      );
      pageWs.send(
        JSON.stringify({
          id: nextId(),
          method: "Input.dispatchKeyEvent",
          params: { type: "keyUp", key: "Enter", code: "Enter" },
        }),
      );
    }
  });
  log(
    `Typed ${text.length} chars locally via CDP${submitAfter ? " + Enter" : ""} (${charDelayMs}ms/char)`,
  );
}

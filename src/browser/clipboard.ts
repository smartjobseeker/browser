/**
 * The clipboard of the container's screen. What a viewer pasted stays in it
 * after they leave, a password as well as anything else, so it is emptied when
 * Chrome moves to another account's profile.
 */
import { spawn } from "child_process";
import type { ChromeProfile } from "./chrome-profile.js";
import { log } from "./log.js";

/** `buffer-cut` is where the VNC server puts a viewer's text (chrome-common.sh, 2c). */
const SELECTIONS = ["buffer-cut", "primary", "clipboard"];

function emptySelection(selection: string, command: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // xclip leaves a process behind that serves the (empty) text, so nothing
    // of ours may stay attached to it.
    const child = spawn(command, ["-i", "-selection", selection], {
      stdio: ["pipe", "ignore", "ignore"],
      env: { ...process.env, DISPLAY: process.env.DISPLAY || ":99" },
      timeout: 3000,
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`xclip ended with ${code} for ${selection}`)),
    );
    child.stdin.on("error", () => {});
    child.stdin.end();
  });
}

/** Whose text may be on the clipboard. Unknown until this client has emptied it once. */
let clipboardOf: ChromeProfile | "unknown" = "unknown";

/**
 * Before Chrome is handed over on `profile`: leave nothing of another account
 * on the clipboard. Asks whose it is, not whether Chrome just switched: a
 * switch that was too slow is found done by the next try, which switches
 * nothing. Throws when it cannot be emptied, and the caller then does not hand
 * the browser over.
 */
export async function clipboardFor(profile: ChromeProfile, command = "xclip"): Promise<void> {
  if (clipboardOf === profile) return;
  clipboardOf = "unknown";
  await emptyClipboard(command);
  clipboardOf = profile;
}

async function emptyClipboard(command: string): Promise<void> {
  for (const selection of SELECTIONS) {
    try {
      await emptySelection(selection, command);
    } catch (err) {
      // An image from before the clipboard bridge has no xclip, and no way for
      // a viewer's text to reach the clipboard either.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
  }
  log("Clipboard emptied");
}

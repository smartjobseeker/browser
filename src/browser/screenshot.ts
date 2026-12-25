/**
 * Screenshots for the live view.
 */
import WebSocket from "ws";
import fs from "fs";
import { spawn } from "child_process";
import { state } from "./state.js";
import { send, log } from "./log.js";
import { inputInFlight } from "./rules-in-browser.js";

export async function handleScreenshotRequest(
  requestId: string,
  format: string,
  quality: number,
  viaX11: boolean = false,
): Promise<void> {
  if (inputInFlight > 0) {
    // An input command is running — skip the capture so we don't compete
    // for the X server / CDP. Live-view treats a null frame as "keep the
    // last image"; the next poll catches up once the input completes.
    send({ type: "screenshotResponse", requestId, data: null });
    return;
  }

  if (viaX11) {
    await captureViaX11(requestId, format);
    return;
  }

  if (!state.cdpWsUrl) {
    send({ type: "screenshotResponse", requestId, data: null });
    return;
  }

  await new Promise<void>((resolve) => {
    const browserWs = new WebSocket(state.cdpWsUrl!);
    const timeout = setTimeout(() => {
      send({ type: "screenshotResponse", requestId, data: null });
      browserWs.close();
      resolve();
    }, 5000);
    let msgId = 1;
    let cdpSessionId = "";

    browserWs.on("open", () => {
      browserWs.send(JSON.stringify({ id: msgId++, method: "Target.getTargets" }));
    });

    browserWs.on("message", (raw: WebSocket.RawData) => {
      try {
        const msg = JSON.parse(raw.toString());

        if (msg.id === 1 && msg.result?.targetInfos) {
          const pages = (
            msg.result.targetInfos as { targetId: string; type: string; url: string }[]
          ).filter(
            (t) => t.type === "page" && !t.url.startsWith("chrome://") && t.url !== "about:blank",
          );
          const target = pages[pages.length - 1] || pages[0];
          if (!target) {
            clearTimeout(timeout);
            send({ type: "screenshotResponse", requestId, data: null });
            browserWs.close();
            resolve();
            return;
          }
          browserWs.send(
            JSON.stringify({
              id: msgId++,
              method: "Target.attachToTarget",
              params: { targetId: target.targetId, flatten: true },
            }),
          );
        }

        if (msg.id === 2 && msg.result?.sessionId) {
          cdpSessionId = msg.result.sessionId;
          browserWs.send(
            JSON.stringify({
              id: msgId++,
              method: "Page.captureScreenshot",
              sessionId: cdpSessionId,
              params: { format, quality },
            }),
          );
        }

        if (msg.id === 3) {
          const data = msg.result?.data || null;
          send({ type: "screenshotResponse", requestId, data });
          if (cdpSessionId) {
            browserWs.send(
              JSON.stringify({
                id: msgId++,
                method: "Target.detachFromTarget",
                params: { sessionId: cdpSessionId },
              }),
            );
          }
          clearTimeout(timeout);
          browserWs.close();
          resolve();
        }
      } catch (err) {
        log(`Screenshot CDP parse error: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    browserWs.on("error", () => {
      clearTimeout(timeout);
      send({ type: "screenshotResponse", requestId, data: null });
      resolve();
    });
  });
}

/**
 * Capture the X11 display via `scrot` — bypasses Chrome's CDP queue
 * entirely. Lets debug screenshots fire without competing with clickAt's
 * own CDP calls (Browser.getWindowForTarget, Page.getLayoutMetrics).
 *
 * Output is the whole X display, which on Xvfb-based Chrome is just
 * Chrome at full size. Marker overlays injected via page.evaluate before
 * this call are rendered into the X framebuffer by Chrome's compositor
 * and therefore appear in the capture.
 *
 * `format` is honored: png by default, jpeg via -t (scrot's --thumbnail
 * isn't quite the same, but scrot 1.x reads -F filename.jpg as a format
 * hint and ImageMagick conversion isn't worth the dependency here).
 */
async function captureViaX11(requestId: string, format: string): Promise<void> {
  const ext = format === "jpeg" ? "jpg" : "png";
  const outPath = `/tmp/sjs-x11-${requestId}.${ext}`;
  try {
    await new Promise<void>((resolve, reject) => {
      // -z: no compression for png (slightly faster); -q: jpeg quality
      // (ignored for png). --silent: don't beep / print to stdout.
      const args =
        format === "jpeg" ? ["--silent", "-q", "85", outPath] : ["--silent", "-z", outPath];
      const proc = spawn("scrot", args, { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      proc.stderr?.on("data", (d) => {
        stderr += d.toString();
      });
      proc.on("error", reject);
      proc.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`scrot exit ${code}: ${stderr.trim()}`));
      });
    });

    const buf = await fs.promises.readFile(outPath);
    const data = buf.toString("base64");
    send({ type: "screenshotResponse", requestId, data });
  } catch (err) {
    log(`captureViaX11 failed: ${err instanceof Error ? err.message : String(err)}`);
    send({ type: "screenshotResponse", requestId, data: null });
  } finally {
    fs.promises.unlink(outPath).catch(() => {});
  }
}

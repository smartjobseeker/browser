/**
 * Opening a page, and scrolling one so its lazy content loads.
 */
import WebSocket from "ws";
import { guardCommand } from "../cdp-guard.js";
import { log, send } from "./log.js";
import { fetchCdpVersion, withDirectPageCdp } from "./cdp.js";

/**
 * Manual-browser entrypoint: open a new tab in the already-running Chrome
 * and navigate to `url`. Independent of any import session — works while
 * an import is in progress (it just adds a tab next to the importer's tab)
 * AND between imports (no CDP bridge required).
 *
 * Routes via the browser-level CDP `Target.createTarget`, which both
 * creates and activates the new target. We don't touch the importer's
 * existing CDP bridge or page sessions, so the running import is
 * unaffected.
 */
export async function handleOpenPage(requestId: string, url: string): Promise<void> {
  try {
    // The same answer the bridge gives the same command: a web address or
    // nothing (cdp-guard.ts).
    const verdict = guardCommand({ method: "Target.createTarget", params: { url } });
    if (verdict.action === "refuse") throw new Error(`Refused by the device: ${verdict.reason}`);
    if (typeof url !== "string" || url === "") throw new Error("openPage needs an address");

    // Fetch /json/version directly — the cached `cdpWsUrl` is only
    // populated after a startSession, but this entrypoint must also
    // work before/between sessions, so we always re-resolve.
    const info = await fetchCdpVersion(5, 500);
    const browserWsUrl = info.webSocketDebuggerUrl as string;
    if (!browserWsUrl) throw new Error("Chrome browser-level CDP URL unavailable");

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(browserWsUrl);
      const timeout = setTimeout(() => {
        ws.close();
        reject(new Error("Target.createTarget timeout"));
      }, 5000);

      ws.on("open", () => {
        // newWindow=false → opens in the existing browser window as a
        // new tab. background=false → activates the new tab so the user
        // lands on it after VNC-connecting.
        ws.send(
          JSON.stringify({
            id: 1,
            method: "Target.createTarget",
            params: { url, newWindow: false, background: false },
          }),
        );
      });

      ws.on("message", (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.id !== 1) return;
          clearTimeout(timeout);
          ws.close();
          if (msg.error) {
            reject(new Error(`Target.createTarget: ${msg.error.message}`));
            return;
          }
          resolve();
        } catch (err) {
          log(`openPage CDP parse error: ${err instanceof Error ? err.message : String(err)}`);
        }
      });

      ws.on("error", (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });

    send({ type: "openPageResponse", requestId, success: true });
    log(`Opened manual page: ${url}`);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log(`ERROR: openPage failed: ${error}`);
    send({ type: "openPageResponse", requestId, success: false, error });
  }
}

export async function handleScrollRevealLazyContent(
  requestId: string,
  viewport: { width: number; height: number },
  maxRounds: number,
  noChangeLimit: number,
): Promise<void> {
  await withDirectPageCdp("scrollRevealLazyContent", 60_000, async (pageWs, nextId) => {
    const cdpCall = <T = Record<string, unknown>>(
      method: string,
      params: Record<string, unknown> = {},
    ): Promise<T> => {
      return new Promise((resolve, reject) => {
        const id = nextId();
        const timer = setTimeout(() => {
          pageWs.removeListener("message", onMsg);
          reject(new Error(`${method} timeout`));
        }, 10_000);

        const onMsg = (raw: WebSocket.RawData) => {
          try {
            const msg = JSON.parse(raw.toString());
            if (msg.id === id) {
              clearTimeout(timer);
              pageWs.removeListener("message", onMsg);
              if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
              else resolve((msg.result || {}) as T);
            }
          } catch (err) {
            log(
              `scrollReveal cdpCall parse error: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        };

        pageWs.on("message", onMsg);
        pageWs.send(JSON.stringify({ id, method, params }));
      });
    };

    const { result: initialResult } = await cdpCall<{ result: { value: number } }>(
      "Runtime.evaluate",
      { expression: "document.documentElement.scrollHeight", returnByValue: true },
    );
    let previousHeight = initialResult.value;
    let totalScrollSteps = 0;
    let noChangeCount = 0;

    for (let round = 0; round < maxRounds && noChangeCount < noChangeLimit; round++) {
      const mouseX = viewport.width * (0.3 + Math.random() * 0.4);
      const mouseY = viewport.height * (0.3 + Math.random() * 0.3);
      const steps = 2 + Math.floor(Math.random() * 3);

      pageWs.send(
        JSON.stringify({
          id: nextId(),
          method: "Input.dispatchMouseEvent",
          params: { type: "mouseMoved", x: mouseX, y: mouseY },
        }),
      );

      for (let i = 0; i < steps; i++) {
        const deltaY = 500 + (Math.random() - 0.5) * 400;
        pageWs.send(
          JSON.stringify({
            id: nextId(),
            method: "Input.dispatchMouseEvent",
            params: { type: "mouseWheel", x: mouseX, y: mouseY, deltaX: 0, deltaY },
          }),
        );
        const delayMs = 80 + Math.random() * 60;
        await new Promise((r) => setTimeout(r, delayMs));
      }
      totalScrollSteps += steps;

      const { result: heightResult } = await cdpCall<{ result: { value: number } }>(
        "Runtime.evaluate",
        { expression: "document.documentElement.scrollHeight", returnByValue: true },
      );
      const currentHeight = heightResult.value;

      if (currentHeight > previousHeight) {
        previousHeight = currentHeight;
        noChangeCount = 0;
        await new Promise((r) => setTimeout(r, 500));
        const { result: afterResult } = await cdpCall<{ result: { value: number } }>(
          "Runtime.evaluate",
          { expression: "document.documentElement.scrollHeight", returnByValue: true },
        );
        if (afterResult.value > previousHeight) {
          previousHeight = afterResult.value;
        }
      } else {
        noChangeCount++;
      }
    }

    send({
      type: "scrollRevealLazyContentResponse",
      requestId,
      success: true,
      totalScrollSteps,
      finalHeight: previousHeight,
    });
    log(`Scroll-reveal done locally: ${totalScrollSteps} steps, height=${previousHeight}px`);
  });
}

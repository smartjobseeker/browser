/**
 * Chrome's own debugging port in this container: its version, its tabs, and one-off commands to a tab.
 */
import WebSocket from "ws";
import http from "http";
import { log } from "./log.js";

export const CDP_PORT = 9222;

/**
 * Look up a page target ID from Chrome's /json endpoint.
 */
/**
 * One HTTP roundtrip → both pageId AND webSocketDebuggerUrl. Used by the
 * persistent page CDP WS setup below; previously each command went through
 * two `/json` fetches (one to find the page id, another to look up the WS
 * URL) on top of opening a fresh WebSocket — pure duplicate work.
 */
export async function fetchPageTarget(): Promise<{
  pageId: string;
  webSocketDebuggerUrl: string;
  url?: string;
}> {
  const targets = await new Promise<
    Array<{ id: string; type: string; webSocketDebuggerUrl?: string; url?: string }>
  >((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${CDP_PORT}/json`, (res) => {
      let data = "";
      res.on("data", (chunk: string) => (data += chunk));
      res.on("end", () => {
        try {
          resolve(JSON.parse(data));
        } catch {
          reject(new Error("Invalid JSON from /json"));
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(3000, () => {
      req.destroy();
      reject(new Error("Timeout fetching CDP targets"));
    });
  });

  const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page?.webSocketDebuggerUrl) {
    throw new Error("No page targets with WebSocket URL found");
  }
  return { pageId: page.id, webSocketDebuggerUrl: page.webSocketDebuggerUrl, url: page.url };
}

type DirectPageCdpAttempt =
  { ok: true } | { ok: false; phase: "connect" | "callback"; error: Error };

/**
 * One connect-and-run attempt against a specific page target. Resolves
 * (never rejects) with a tagged result so the caller can decide whether the
 * failure is retryable:
 *   - `phase: "connect"` — the websocket never fired `open` within
 *     connectTimeoutMs. The target was likely torn down by an in-flight
 *     navigation; a refetch may find a live one.
 *   - `phase: "callback"` — we connected but the CDP work stalled or threw.
 *     Retrying against a new socket won't help.
 */
async function attemptDirectPageCdp(
  label: string,
  connectTimeoutMs: number,
  overallTimeoutMs: number,
  target: { pageId: string; webSocketDebuggerUrl: string; url?: string },
  fn: (pageWs: WebSocket, nextId: () => number) => Promise<void>,
): Promise<DirectPageCdpAttempt> {
  const targetLabel = target.url ?? target.pageId;
  return new Promise<DirectPageCdpAttempt>((resolve) => {
    let phase: "connect" | "callback" = "connect";
    let settled = false;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let overallTimer: ReturnType<typeof setTimeout> | undefined;
    const pageWs = new WebSocket(target.webSocketDebuggerUrl);
    let msgId = 1;
    const nextId = () => msgId++;

    const settle = (result: DirectPageCdpAttempt) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(overallTimer);
      pageWs.close();
      resolve(result);
    };

    // Short timer covering the connect phase only: a healthy local page target
    // opens its WS in <1ms, so a stall here is the retryable stale-target case.
    connectTimer = setTimeout(() => {
      if (phase !== "connect") return;
      settle({
        ok: false,
        phase: "connect",
        // "<label>: …" shape so isAutomationErrorMessage's anchored patterns
        // (/^clickAt:/, /^clickElement:/) classify it as a tooling error.
        error: new Error(`${label}: timeout — websocket never opened (target ${targetLabel})`),
      });
    }, connectTimeoutMs);

    // Overall budget for the whole attempt (connect + callback).
    overallTimer = setTimeout(() => {
      settle({
        ok: false,
        phase,
        error: new Error(
          `${label}: timeout — ${
            phase === "connect" ? "websocket never opened" : "callback stalled"
          } (target ${targetLabel})`,
        ),
      });
    }, overallTimeoutMs);

    pageWs.on("open", async () => {
      phase = "callback";
      clearTimeout(connectTimer);
      try {
        await fn(pageWs, nextId);
        settle({ ok: true });
      } catch (err) {
        settle({
          ok: false,
          phase: "callback",
          error: err instanceof Error ? err : new Error(String(err)),
        });
      }
    });

    pageWs.on("error", (err) => {
      settle({
        ok: false,
        phase,
        error: err instanceof Error ? err : new Error(String(err)),
      });
    });
  });
}

/**
 * Open a fresh CDP WebSocket to the active page target, run a callback,
 * and close it. Per-call (not persistent) — an earlier attempt at a
 * shared persistent WS hit Proxy timeouts during login flows where the
 * page navigates across origins and the WS goes stale without firing a
 * close event; the readyState check still saw "OPEN" while operations
 * hung until the parent's 10s ack timer.
 *
 * Even a fresh per-call WS can hang: if the page navigates *while we are
 * connecting* (one board's search submit fires an SPA nav that tears down the
 * page target mid-click — run 1115), the socket never fires `open` and stalls
 * until the timeout, surfacing as an opaque "<label> timeout" that hides which
 * phase failed. So we split the budget: the connect phase gets its own short
 * timeout, and if it stalls we refetch the (now-current) target and retry once.
 * A stall or throw *after* connect is not retryable. The error message names
 * the failed phase and target for the preview debug tool.
 */
export async function withDirectPageCdp(
  label: string,
  timeoutMs: number,
  fn: (pageWs: WebSocket, nextId: () => number) => Promise<void>,
): Promise<void> {
  const CONNECT_TIMEOUT_MS = Math.min(3000, timeoutMs);
  const started = Date.now();
  const maxAttempts = 2;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const remaining = timeoutMs - (Date.now() - started);
    if (remaining <= 0) {
      throw new Error(`${label}: timeout — budget exhausted after ${attempt - 1} attempt(s)`);
    }
    const target = await fetchPageTarget();
    const result = await attemptDirectPageCdp(
      label,
      Math.min(CONNECT_TIMEOUT_MS, remaining),
      remaining,
      target,
      fn,
    );
    if (result.ok) return;
    if (result.phase === "connect" && attempt < maxAttempts) {
      log(
        `${label}: websocket never opened for target ${
          target.url ?? target.pageId
        } within ${Math.min(CONNECT_TIMEOUT_MS, remaining)}ms — target likely churned by navigation, refetching and retrying`,
      );
      continue;
    }
    throw result.error;
  }
  // Loop always returns on success or throws above; this satisfies the
  // compiler's control-flow analysis.
  throw new Error(`${label}: timeout`);
}

/**
 * Fetch Chrome's /json/version — wait for Chrome to be ready.
 */
export async function fetchCdpVersion(
  maxRetries = 30,
  retryDelay = 500,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let attempts = 0;
    const attempt = () => {
      attempts++;
      const req = http.get(`http://127.0.0.1:${CDP_PORT}/json/version`, (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            reject(new Error(`Invalid JSON from Chrome /json/version`));
          }
        });
      });
      req.on("error", () => {
        if (attempts < maxRetries) {
          setTimeout(attempt, retryDelay);
        } else {
          reject(new Error(`Chrome CDP not available after ${maxRetries} attempts`));
        }
      });
      req.setTimeout(2000, () => {
        req.destroy();
        if (attempts < maxRetries) {
          setTimeout(attempt, retryDelay);
        } else {
          reject(new Error(`Chrome /json/version timeout after ${maxRetries} attempts`));
        }
      });
    };
    attempt();
  });
}

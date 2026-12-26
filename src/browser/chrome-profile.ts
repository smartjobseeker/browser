/**
 * Which Chrome profile a session runs on: one per platform account.
 *
 * Chrome's user-data dir is owned by the supervisor loop in chrome-common.sh,
 * not by this runtime. We request a profile switch by writing the desired dir
 * to a file; the supervisor restarts Chrome on it and echoes the live dir into
 * another. Keeps each platform account's cookies / remember-me state isolated
 * instead of sharing one profile across accounts (which made accounts stomp
 * each other's session and triggered "new device" emails).
 */
import fs from "fs";
import path from "path";
import { log } from "./log.js";

const SESSIONS_DIR = "/data/sessions";

/**
 * Below the 30 s the server waits for a session to start, so it hears why this
 * one did not. An answer after that could reach the next session's wait.
 */
const SWITCH_TIMEOUT_MS = 25_000;

/**
 * An account's own profile by its id, or `idle`: one nobody signs in to, where
 * a shared device waits between two people's turns. Left out, the profile every
 * account shared before each had its own.
 */
export type ChromeProfile = number | "idle" | undefined;

function profileDirFor(profile: ChromeProfile): string {
  return profile === undefined
    ? `${SESSIONS_DIR}/chrome-user-data`
    : `${SESSIONS_DIR}/chrome-profiles/profile-${profile}`;
}

/** Where the two files are. Another folder only in tests. */
function desiredFile(dir: string): string {
  return path.join(dir, ".desired-profile-dir");
}
function currentFile(dir: string): string {
  return path.join(dir, ".current-profile-dir");
}

function read(file: string): string {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

/**
 * The supervisor writes the current dir at boot only on images that support
 * per-credential profile switching. If it's absent we're on an older image
 * that pins one user-data dir, and there is nothing to switch or to check.
 * This keeps the auto-updated runtime tarball safe to land before the image
 * is re-pulled.
 */
export function canSwitch(dir: string = SESSIONS_DIR): boolean {
  return fs.existsSync(currentFile(dir));
}

/**
 * Have Chrome run on this credential's user-data dir before we bridge to it,
 * and throw when it does not get there in time: the browser that is open then
 * is signed in to another account, and a session must not run in it.
 *
 * A request that timed out stays in place, so a slow device finishes the
 * switch and the next try finds it done.
 */
export async function ensureChromeProfile(
  profile?: ChromeProfile,
  { dir = SESSIONS_DIR, timeoutMs = SWITCH_TIMEOUT_MS, pollMs = 500 } = {},
): Promise<void> {
  if (!canSwitch(dir)) return;

  const target = profileDirFor(profile);

  // Asked for even when Chrome is on it already: an earlier request that timed
  // out may still be waiting, and would take Chrome away during this session.
  if (read(desiredFile(dir)) !== target) fs.writeFileSync(desiredFile(dir), target);
  if (read(currentFile(dir)) === target) return;

  log(`Switching Chrome profile dir -> ${target}`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
    if (read(currentFile(dir)) === target) return;
  }
  throw new Error(
    `Chrome did not switch to this account's profile within ${timeoutMs / 1000} s, so the session was not started in another account's`,
  );
}

/** Whether Chrome is on this profile already, or on an image with only one. */
export function isOnProfile(
  profile?: ChromeProfile,
  { dir = SESSIONS_DIR }: { dir?: string } = {},
): boolean {
  return !canSwitch(dir) || read(currentFile(dir)) === profileDirFor(profile);
}

/**
 * Throw when Chrome is on another profile than this credential's. The
 * supervisor names the profile before it launches Chrome on it, so asked after
 * Chrome answered, this says which profile that answer came from.
 */
export function assertChromeProfile(
  profile?: ChromeProfile,
  { dir = SESSIONS_DIR }: { dir?: string } = {},
): void {
  if (!isOnProfile(profile, { dir })) {
    throw new Error("Chrome is on another account's profile, so the session was not started");
  }
}

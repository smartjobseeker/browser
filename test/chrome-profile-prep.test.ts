/**
 * What chrome-common.sh does to a profile before each launch, run for real on
 * a scratch profile: Chrome's leftover locks go, the open tabs go, the
 * preferences say the last exit was clean.
 *
 * The locks are why this is tested. A container that was killed leaves
 * `SingletonLock` behind, and Chrome then refuses the profile ("in use by
 * another Chrome process on another computer") on every launch. The step runs
 * two ways, as the user Chrome runs as (through a shell of that user's) and
 * directly when Chrome runs as root, and the direct way once cleaned the locks
 * of the wrong directory: a loop variable in one function replaced the
 * caller's variable of the same name.
 *
 * The functions are cut out of the script, because sourcing it starts Xvfb,
 * VNC and Chrome.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it } from "node:test";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "chrome-common.sh");
const FUNCTIONS = ["setup_preferences", "cleanup_session_data", "cleanup_locks", "prepare_profile"];

/** The named functions' definitions, as the script has them. */
function functions(): string {
  const source = readFileSync(SCRIPT, "utf8");
  return FUNCTIONS.map((name) => {
    const found = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, "m").exec(source);
    assert.ok(found, `${name}() is in chrome-common.sh`);
    return found[0];
  }).join("\n");
}

let profile: string;

/** A profile the way a killed container leaves it. */
function killedProfile(): void {
  mkdirSync(join(profile, "Default", "Sessions"), { recursive: true });
  mkdirSync(join(profile, "Default", "Session Storage"), { recursive: true });
  writeFileSync(join(profile, "Default", "Sessions", "Tabs_1"), "open tabs");
  writeFileSync(join(profile, "Default", "Session Storage", "000003.log"), "storage");
  writeFileSync(join(profile, "Default", "Cookies"), "the sign-ins");
  writeFileSync(
    join(profile, "Default", "Preferences"),
    JSON.stringify({ profile: { exit_type: "Crashed", name: "Person 1" } }),
  );
  // Chrome's locks are links that point at nothing a file system has.
  symlinkSync("oldhost-69", join(profile, "SingletonLock"));
  symlinkSync("17830456903135326278", join(profile, "SingletonCookie"));
  symlinkSync("/tmp/com.google.Chrome.gone/SingletonSocket", join(profile, "SingletonSocket"));
}

/** `prepare_profile <profile> [prefix...]` in a shell that has only the functions. */
function prepare(...prefix: string[]): void {
  prepareWith({}, ...prefix);
}

/** The same, with these added to the environment the launcher has. */
function prepareWith(env: Record<string, string>, ...prefix: string[]): void {
  const run = spawnSync(
    "bash",
    ["-c", `${functions()}\nprepare_profile "$@"`, "prepare", profile, ...prefix],
    {
      encoding: "utf8",
      env: { ...process.env, ...env },
    },
  );
  assert.equal(run.status, 0, run.stderr);
}

function lockLeft(name: string): boolean {
  try {
    lstatSync(join(profile, name));
    return true;
  } catch {
    return false;
  }
}

function assertPrepared(): void {
  for (const lock of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    assert.equal(lockLeft(lock), false, `${lock} is removed`);
  }
  assert.deepEqual(readdirSync(join(profile, "Default", "Sessions")), []);
  assert.deepEqual(readdirSync(join(profile, "Default", "Session Storage")), []);
  assert.equal(readFileSync(join(profile, "Default", "Cookies"), "utf8"), "the sign-ins");
  const preferences = JSON.parse(readFileSync(join(profile, "Default", "Preferences"), "utf8"));
  assert.equal(preferences.profile.exit_type, "Normal");
  assert.equal(preferences.profile.name, "Person 1");
}

describe("the profile before a launch", () => {
  beforeEach(() => {
    profile = mkdtempSync(join(tmpdir(), "sjs-profile-"));
  });
  afterEach(() => {
    rmSync(profile, { recursive: true, force: true });
  });

  it("is cleaned when Chrome runs as root (the step runs directly)", () => {
    killedProfile();
    prepare();
    assertPrepared();
  });

  it("is cleaned when Chrome runs as a user (the step runs through that user's shell)", () => {
    killedProfile();
    // `env` stands in for the switch of user: a command that runs its arguments.
    prepare("env");
    assertPrepared();
  });

  // Chrome takes LANGUAGE only when it makes a profile, and keeps its first
  // choice in the preferences after that: an existing profile changes
  // language only here.
  it("takes the launcher's languages, in a shell of Chrome's user too", () => {
    killedProfile();
    prepareWith({ BROWSER_LANGUAGES: "nl-NL,nl,en-US,en" }, "env");
    assertPrepared();
    const preferences = JSON.parse(readFileSync(join(profile, "Default", "Preferences"), "utf8"));
    assert.equal(preferences.intl.accept_languages, "nl-NL,nl,en-US,en");
    assert.equal(preferences.intl.selected_languages, "nl-NL,nl,en-US,en");
  });

  it("leaves the profile's languages alone when the launcher has none", () => {
    killedProfile();
    const file = join(profile, "Default", "Preferences");
    const before = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...before, intl: { accept_languages: "de-DE,de" } }));
    prepareWith({ BROWSER_LANGUAGES: "" });
    assert.equal(JSON.parse(readFileSync(file, "utf8")).intl.accept_languages, "de-DE,de");
  });

  it("makes a profile that does not exist yet", () => {
    rmSync(profile, { recursive: true, force: true });
    prepare();
    assert.ok(existsSync(join(profile, "Default", "Preferences")));
  });
});

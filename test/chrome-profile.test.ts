/**
 * A session must never run in another account's Chrome profile. The two files
 * the runtime and the supervisor (chrome-common.sh) talk through stand in for
 * the supervisor here.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { assertChromeProfile, ensureChromeProfile } from "../src/browser/chrome-profile.js";

const PROFILE_1 = "/data/sessions/chrome-profiles/profile-1";
const PROFILE_2 = "/data/sessions/chrome-profiles/profile-2";

let dir: string;
const file = (name: string) => path.join(dir, name);
const current = (value: string) => fs.writeFileSync(file(".current-profile-dir"), `${value}\n`);
const desired = () => fs.readFileSync(file(".desired-profile-dir"), "utf8");
const quick = () => ({ dir, timeoutMs: 60, pollMs: 5 });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "chrome-profile-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("ensureChromeProfile", () => {
  it("refuses the session when Chrome stays on another account's profile", async () => {
    current(PROFILE_1);
    await assert.rejects(ensureChromeProfile(2, quick()), /did not switch to this account's/);
    // Left in place, so the next try can find the switch done.
    assert.equal(desired(), PROFILE_2);
  });

  it("goes on once the supervisor confirms the switch", async () => {
    current(PROFILE_1);
    const switching = ensureChromeProfile(2, { dir, timeoutMs: 5000, pollMs: 5 });
    setTimeout(() => current(PROFILE_2), 20);
    await switching;
    assertChromeProfile(2, { dir });
  });

  it("withdraws an earlier request that is still waiting", async () => {
    current(PROFILE_1);
    await assert.rejects(ensureChromeProfile(2, quick()));
    await ensureChromeProfile(1, quick());
    assert.equal(desired(), PROFILE_1);
  });

  it("asks for the shared profile when the server names no account", async () => {
    current(PROFILE_1);
    await assert.rejects(ensureChromeProfile(undefined, quick()));
    assert.equal(desired(), "/data/sessions/chrome-user-data");
  });

  it("has a profile of nobody's for between two people's turns", async () => {
    current(PROFILE_1);
    const switching = ensureChromeProfile("idle", { dir, timeoutMs: 5000, pollMs: 5 });
    setTimeout(() => current("/data/sessions/chrome-profiles/profile-idle"), 20);
    await switching;
    assert.equal(desired(), "/data/sessions/chrome-profiles/profile-idle");
    assertChromeProfile("idle", { dir });
  });

  it("leaves an older image, which cannot switch, alone", async () => {
    await ensureChromeProfile(2, quick());
    assertChromeProfile(2, { dir });
    assert.equal(fs.existsSync(file(".desired-profile-dir")), false);
  });
});

describe("assertChromeProfile", () => {
  it("refuses a browser that moved to another profile since", () => {
    current(PROFILE_2);
    assert.throws(() => assertChromeProfile(1, { dir }), /another account's profile/);
  });
});

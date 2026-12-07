/**
 * The managed Chrome policy baked into the image closes the browser's own
 * controls to the keyboard the live view relays: no `file:` address, no OS
 * file dialog, no download. What each key does, and that it leaves the CDP
 * port the bridge drives untouched, was tried in a throwaway container
 * against the real image browser (Chrome 149 and 158); chrome-policies/README.md
 * and the ops repo planning/PRE-LAUNCH-REVIEW.md 3.15 have the notes. This
 * check guards the shipped file against an accidental edit and against the
 * Dockerfile copying it to the wrong place.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const policyPath = fileURLToPath(new URL("../chrome-policies/managed/sjs.json", import.meta.url));
const dockerfile = readFileSync(fileURLToPath(new URL("../Dockerfile", import.meta.url)), "utf8");

describe("managed Chrome policy", () => {
  const raw = readFileSync(policyPath, "utf8");
  const policy = JSON.parse(raw) as Record<string, unknown>;

  it("is pure JSON with no unknown keys that Chrome would flag", () => {
    // Every key is a real Chrome policy; a stray one (e.g. a comment key)
    // shows as an error in chrome://policy, so keep the rationale in the
    // README, not in the file.
    assert.deepEqual(Object.keys(policy).sort(), [
      "AllowFileSelectionDialogs",
      "DownloadRestrictions",
      "ExtensionInstallBlocklist",
      "URLBlocklist",
    ]);
  });

  it("refuses every file: address", () => {
    assert.deepEqual(policy.URLBlocklist, ["file://*"]);
  });

  it("shuts the OS file dialogs the keyboard would open", () => {
    assert.equal(policy.AllowFileSelectionDialogs, false);
  });

  it("blocks all downloads (3 = DOWNLOADS_AND_DANGEROUS_DOWNLOADS_DISALLOWED)", () => {
    assert.equal(policy.DownloadRestrictions, 3);
  });

  it("blocks extension installs", () => {
    assert.deepEqual(policy.ExtensionInstallBlocklist, ["*"]);
  });

  it("does not disable the dev tools, which would disturb the CDP port the bridge uses", () => {
    // Left reachable on purpose; see the README.
    assert.ok(!("DeveloperToolsAvailability" in policy));
  });

  it("the Dockerfile copies the policy to the directory Chrome reads", () => {
    assert.match(
      dockerfile,
      /COPY chrome-policies\/managed\/ \/etc\/opt\/chrome\/policies\/managed\//,
    );
  });
});

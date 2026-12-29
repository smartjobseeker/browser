/**
 * The managed Chrome policy baked into the image closes the browser's own
 * controls to the keyboard the live view relays: no `file:` address, no OS
 * file dialog, no download. It also keeps every page off the container's own
 * loopback addresses, where the browser's debugging port answers. What each key does, and that it leaves the CDP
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
      "EnableMediaRouter",
      "ExtensionInstallBlocklist",
      "MaxConnectionsPerProxy",
      "NewTabPageLocation",
      "PasswordLeakDetectionEnabled",
      "PasswordManagerEnabled",
      "PrintingEnabled",
      "URLBlocklist",
    ]);
  });

  it("refuses every file: address, and every page on the container's own loopback", () => {
    // The loopback entries keep pages off the browser's debugging port: a page
    // loaded from that port's own address is accepted by Chrome 158 as a
    // debugging client, past the command filter. Each entry was tried; the
    // README has the notes. Removing one reopens that without any test of
    // behaviour failing, so the list is pinned here.
    assert.deepEqual(policy.URLBlocklist, [
      "file://*",
      "chrome://*",
      "devtools://*",
      "127.0.0.1",
      "localhost",
      "[::1]",
      "[::ffff:7f00:1]",
      "0.0.0.0",
    ]);
  });

  it("shuts the OS file dialogs the keyboard would open", () => {
    assert.equal(policy.AllowFileSelectionDialogs, false);
  });

  it("shuts printing: the system's print dialog browses the disk and writes to it", () => {
    assert.equal(policy.PrintingEnabled, false);
  });

  it("blocks all downloads (3 = DOWNLOADS_AND_DANGEROUS_DOWNLOADS_DISALLOWED)", () => {
    assert.equal(policy.DownloadRestrictions, 3);
  });

  it("saves no password, and asks nobody whether one has leaked", () => {
    assert.equal(policy.PasswordManagerEnabled, false);
    assert.equal(policy.PasswordLeakDetectionEnabled, false);
  });

  it("blocks extension installs", () => {
    assert.deepEqual(policy.ExtensionInstallBlocklist, ["*"]);
  });

  it("shuts the dev tools and Chrome's own pages by address, a new tab included", () => {
    // From the dev tools' protocol monitor a page could be handed any file
    // Chrome's user can read, and chrome://inspect connects by itself, past the
    // proxy. A new tab is one of Chrome's own pages, so it opens an empty one.
    assert.ok((policy.URLBlocklist as string[]).includes("devtools://*"));
    assert.ok((policy.URLBlocklist as string[]).includes("chrome://*"));
    assert.equal(policy.NewTabPageLocation, "about:blank");
  });

  it("does not cast to a screen in the house, and gives the one proxy enough connections", () => {
    assert.equal(policy.EnableMediaRouter, false);
    assert.equal(policy.MaxConnectionsPerProxy, 99);
  });

  it("does not switch the dev tools off as such, which would take the CDP port the bridge uses", () => {
    assert.ok(!("DeveloperToolsAvailability" in policy));
  });

  it("the Dockerfile copies the policy to the directory Chrome reads", () => {
    assert.match(
      dockerfile,
      /COPY chrome-policies\/managed\/ \/etc\/opt\/chrome\/policies\/managed\//,
    );
  });
});

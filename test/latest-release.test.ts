/** Which release the running app leaves for, which has to be what bootstrap.sh installs. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isOlder, versionToMoveTo } from "../src/latest-release.js";

const release = (tag_name: string) => ({
  tag_name,
  assets: [
    { name: `sjs-browser-${tag_name}.tar.gz` },
    { name: `sjs-browser-${tag_name}.tar.gz.minisig` },
  ],
});

describe("isOlder", () => {
  it("goes by number, with a pre-release before its release", () => {
    const inOrder = ["1.0.7-beta.9", "1.0.7-beta.10", "1.0.7", "1.0.10-beta.1", "1.0.10", "1.1.0"];
    for (const [i, a] of inOrder.entries()) {
      for (const [j, b] of inOrder.entries()) assert.equal(isOlder(a, b), i < j, `${a} < ${b}`);
    }
  });
});

describe("versionToMoveTo", () => {
  const list = ["v1.0.7-beta.9", "v1.0.7-beta.10", "v1.0.6"].map(release);

  it("finds the highest version in the beta channel's list, whatever its order", () => {
    assert.equal(versionToMoveTo(list, "1.0.7-beta.9", false), "1.0.7-beta.10");
    assert.equal(versionToMoveTo(list, "1.0.7-beta.10", false), null);
  });

  it("does not leave for an older release, which the bootstrap would refuse", () => {
    assert.equal(versionToMoveTo(release("v1.0.6"), "1.0.7", false), null);
  });

  it("follows a pinned tag either way", () => {
    assert.equal(versionToMoveTo(release("v1.0.6"), "1.0.7", true), "1.0.6");
    assert.equal(versionToMoveTo(release("v1.0.7"), "1.0.7", true), null);
  });

  it("waits for a release's files, and stays when there is nothing", () => {
    const bare = { tag_name: "v1.0.7-beta.11", assets: [] };
    assert.equal(versionToMoveTo([bare, ...list], "1.0.7-beta.10", false), null);
    assert.equal(versionToMoveTo([], "1.0.7", false), null);
  });
});

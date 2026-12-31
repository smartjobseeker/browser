/**
 * bootstrap.sh, run for real in a scratch directory.
 *
 * The script is the update path of every running image, so a mistake in it
 * strands those images until someone pulls a new one by hand. Here it runs
 * with its three fixed paths pointed at a scratch directory and with stand-ins
 * on PATH for the two commands that reach outside: `curl` serves a release
 * manifest and a tarball from files, and `minisign` accepts or refuses on a
 * flag. `tar`, `jq` and the script's own logic are the real ones. The runtime
 * each tarball carries is a one-line script that prints its version, which is
 * how a test reads what the image would have started.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { existsSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it } from "node:test";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let root: string;
let apps: string;
let served: string;
let script: string;

function executable(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/bash\n${body}\n`);
  chmodSync(path, 0o755);
}

/** A runtime directory the way a release lays it out, whose start-up prints `RAN <label>`. */
function runtime(dir: string, label: string, buildInfo?: Record<string, string>): void {
  mkdirSync(join(dir, "src"), { recursive: true });
  executable(join(dir, "node_modules/.bin/tsx"), `echo "RAN ${label}"`);
  if (buildInfo) writeFileSync(join(dir, ".build-info.json"), JSON.stringify(buildInfo));
}

/** Publish a release: the manifest the channel returns, and the tarball behind it. */
function publish(tag: string, options: { saysItIs?: string; signed?: boolean } = {}): void {
  const version = options.saysItIs ?? tag.replace(/^v/, "");
  const staging = join(root, "staging");
  rmSync(staging, { recursive: true, force: true });
  runtime(staging, version, { version, tag: `v${version}` });
  execFileSync("tar", ["czf", join(served, "app.tar.gz"), "-C", staging, "."]);
  writeFileSync(
    join(served, "release.json"),
    JSON.stringify({
      tag_name: tag,
      assets: [
        { name: `sjs-browser-${tag}.tar.gz`, browser_download_url: "https://dl.test/app.tar.gz" },
        {
          name: `sjs-browser-${tag}.tar.gz.minisig`,
          browser_download_url: "https://dl.test/app.tar.gz.minisig",
        },
      ],
    }),
  );
  if (options.signed === false) rmSync(join(served, "signature-ok"), { force: true });
  else writeFileSync(join(served, "signature-ok"), "");
}

/** Put a version on disk as an earlier run would have left it, optionally as the running one. */
function installed(version: string, options: { current?: boolean } = {}): void {
  runtime(join(apps, version), version, { version, tag: `v${version}` });
  if (options.current) {
    execFileSync("ln", ["-sfn", join(apps, version), join(apps, "current")]);
  }
}

function boot(channel?: string, autoUpdate?: string): { started: string; log: string } {
  const result = spawnSync("bash", [script], {
    encoding: "utf8",
    env: {
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      SERVED: served,
      ...(channel ? { SJS_BROWSER_CHANNEL: channel } : {}),
      ...(autoUpdate !== undefined ? { SJS_BROWSER_AUTO_UPDATE: autoUpdate } : {}),
    },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const started = /^RAN (.+)$/m.exec(result.stdout)?.[1] ?? "";
  return { started, log: result.stdout };
}

function current(): string | null {
  const link = join(apps, "current");
  return existsSync(link) ? basename(readlinkSync(link)) : null;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bootstrap-test-"));
  apps = join(root, "data/app");
  served = join(root, "served");
  mkdirSync(served, { recursive: true });

  const baked = join(root, "baked");
  runtime(baked, "baked");
  script = join(root, "bootstrap.sh");
  const patched = readFileSync(join(REPO_ROOT, "bootstrap.sh"), "utf8")
    .replace('APPS_DIR="/data/app"', `APPS_DIR="${apps}"`)
    .replace('PUBKEY="/sjs-browser/release.pub"', `PUBKEY="${join(root, "release.pub")}"`)
    .replace('BAKED_DIR="/sjs-browser"', `BAKED_DIR="${baked}"`);
  assert.equal(patched.includes(apps) && patched.includes(baked), true, "paths not patched");
  writeFileSync(script, patched);

  // curl: the manifest for the API, the files for the downloads, and a
  // failure for the manifest when nothing is published (offline).
  executable(
    join(root, "bin/curl"),
    [
      'out=""; url=""',
      "while [ $# -gt 0 ]; do",
      '  case "$1" in',
      '    -o) out="$2"; shift ;;',
      '    http*) url="$1" ;;',
      "  esac",
      "  shift",
      "done",
      'case "$url" in',
      '  *api.github.com*) [ -f "$SERVED/release.json" ] || exit 22; cat "$SERVED/release.json" ;;',
      '  *.tar.gz) cp "$SERVED/app.tar.gz" "$out" ;;',
      '  *.minisig) echo signature > "$out" ;;',
      "  *) exit 22 ;;",
      "esac",
    ].join("\n"),
  );
  executable(join(root, "bin/minisign"), '[ -f "$SERVED/signature-ok" ]');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("a first boot", () => {
  it("installs the published release and starts it", () => {
    publish("v1.0.6");

    assert.equal(boot().started, "1.0.6");
    assert.equal(current(), "1.0.6");
  });

  it("starts the build in the image when nothing can be fetched", () => {
    assert.equal(boot().started, "baked");
    assert.equal(current(), null);
  });

  it("starts the build in the image when the signature does not verify", () => {
    publish("v1.0.6", { signed: false });

    const { started, log } = boot();

    assert.equal(started, "baked");
    assert.match(log, /signature verification FAILED/);
    assert.equal(existsSync(join(apps, "1.0.6")), false);
  });
});

describe("a later boot", () => {
  it("moves to a newer release, by number and not by spelling", () => {
    installed("1.0.9", { current: true });
    publish("v1.0.10");

    assert.equal(boot().started, "1.0.10");
    assert.equal(basename(readlinkSync(join(apps, "previous"))), "1.0.9");
  });

  it("keeps running what it has while offline", () => {
    installed("1.0.6", { current: true });

    assert.equal(boot().started, "1.0.6");
  });

  it("does not download a release it already has", () => {
    installed("1.0.6", { current: true });
    publish("v1.0.6", { signed: false });

    const { started, log } = boot();

    assert.equal(started, "1.0.6");
    assert.match(log, /already on disk/);
  });
});

describe("a release that is not what it says", () => {
  it("refuses an older signed build offered under a newer tag", () => {
    installed("1.0.6", { current: true });
    publish("v1.0.9", { saysItIs: "1.0.3" });

    const { started, log } = boot();

    assert.equal(started, "1.0.6");
    assert.match(log, /says it is '1\.0\.3', refusing to install/);
    assert.equal(existsSync(join(apps, "1.0.9")), false);
    assert.equal(current(), "1.0.6");
  });

  it("does not step back to an older release on the stable channel", () => {
    installed("1.0.6", { current: true });
    publish("v1.0.5");

    const { started, log } = boot();

    assert.equal(started, "1.0.6");
    assert.match(log, /older than the running 1\.0\.6/);
    assert.equal(current(), "1.0.6");
  });

  it("does not step back to an older release that is already on disk", () => {
    installed("1.0.5");
    installed("1.0.6", { current: true });
    publish("v1.0.5");

    assert.equal(boot().started, "1.0.6");
    assert.equal(current(), "1.0.6");
  });

  it("follows a pinned tag to an older release, because that was asked for", () => {
    installed("1.0.6", { current: true });
    publish("v1.0.5");

    assert.equal(boot("v1.0.5").started, "1.0.5");
    assert.equal(current(), "1.0.5");
  });
});

describe("turning auto-update off", () => {
  it("runs what an earlier start installed, not the newer release", () => {
    installed("1.0.6", { current: true });
    publish("v1.0.7");

    assert.equal(boot(undefined, "false").started, "1.0.6");
    assert.equal(current(), "1.0.6");
  });

  it("runs the image's own code when nothing was installed", () => {
    publish("v1.0.7");

    assert.equal(boot(undefined, "false").started, "baked");
    assert.equal(current(), null);
  });

  it("wins from a channel, and says the channel is not followed", () => {
    publish("v1.0.7-beta.2");

    const { started, log } = boot("beta", "false");
    assert.equal(started, "baked");
    assert.match(log, /channel 'beta' is not followed/);
  });

  it("takes the other ways to write no", () => {
    publish("v1.0.7");

    for (const value of ["False", "0", "no", "off"]) {
      assert.equal(boot(undefined, value).started, "baked", value);
    }
  });

  it("still takes the channel's older 'disabled', whatever this one says", () => {
    publish("v1.0.7");

    assert.equal(boot("disabled").started, "baked");
    assert.equal(boot("disabled", "true").started, "baked");
  });

  it("keeps updating on an empty or unreadable value, and warns about the last", () => {
    publish("v1.0.7");

    assert.equal(boot(undefined, "").started, "1.0.7");
    const { started, log } = boot(undefined, "maybe");
    assert.equal(started, "1.0.7");
    assert.match(log, /WARN: SJS_BROWSER_AUTO_UPDATE is 'maybe'/);
  });

  it("hands the running code plain true or false", () => {
    executable(
      join(root, "baked/node_modules/.bin/tsx"),
      'echo "RAN update=$SJS_BROWSER_AUTO_UPDATE"',
    );

    assert.equal(boot(undefined, "Off").started, "update=false");
    assert.equal(boot("disabled").started, "update=false");
    assert.equal(boot().started, "update=true");
  });
});

describe("pre-releases on the beta channel", () => {
  /** The channel's list, in GitHub's order, with `tag` as the one the download belongs to. */
  function list(tag: string, others: { above?: string[]; below?: string[]; bare?: string[] } = {}) {
    publish(tag);
    const path = join(served, "release.json");
    const release = JSON.parse(readFileSync(path, "utf8"));
    const as = (tag_name: string) => ({ ...release, tag_name });
    const bare = (others.bare ?? []).map((tag_name) => ({ tag_name, assets: [] }));
    const all = [
      ...bare,
      ...(others.above ?? []).map(as),
      release,
      ...(others.below ?? []).map(as),
    ];
    writeFileSync(path, JSON.stringify(all));
  }

  it("moves from a pre-release to its release", () => {
    installed("1.0.7-beta.1", { current: true });
    list("v1.0.7");

    assert.equal(boot("beta").started, "1.0.7");
  });

  it("moves from one pre-release to the next", () => {
    installed("1.0.7-beta.2", { current: true });
    list("v1.0.7-beta.10");

    assert.equal(boot("beta").started, "1.0.7-beta.10");
  });

  it("does not step back from a release to its pre-release", () => {
    installed("1.0.7", { current: true });
    list("v1.0.7-beta.2");

    assert.equal(boot("beta").started, "1.0.7");
  });

  it("takes the highest version, wherever GitHub puts it in the list", () => {
    installed("1.0.7-beta.9", { current: true });
    list("v1.0.7-beta.10", { above: ["v1.0.7-beta.9"], below: ["v1.0.7-beta.8", "v1.0.6"] });

    assert.equal(boot("beta").started, "1.0.7-beta.10");
  });

  it("takes a release over its pre-releases", () => {
    list("v1.0.7", { above: ["v1.0.7-beta.10"] });

    assert.equal(boot("beta").started, "1.0.7");
  });

  it("passes over a release whose files are not there yet, and a tag that is no version", () => {
    list("v1.0.7-beta.10", { above: ["vnext"], bare: ["v1.0.7-beta.11"] });

    assert.equal(boot("beta").started, "1.0.7-beta.10");
  });

  it("keeps what it has when the list is empty", () => {
    installed("1.0.7-beta.9", { current: true });
    writeFileSync(join(served, "release.json"), "[]");

    assert.equal(boot("beta").started, "1.0.7-beta.9");
  });
});

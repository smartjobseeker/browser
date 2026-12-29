/**
 * What chrome-common.sh puts between two people who use one browser: a way out
 * that does not lead into the house, and one open profile at a time. The shell
 * functions are run for real, with stand-ins for the switch of user, `chown`
 * and `find`, because a test is not root. The whole was tried in a container;
 * chrome-policies/README.md.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { features } from "../src/browser.ts";

const file = (name: string) => readFileSync(fileURLToPath(new URL(name, import.meta.url)), "utf8");
const common = file("../chrome-common.sh");

function shellFunction(name: string): string {
  const found = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, "m").exec(common);
  assert.ok(found, `${name}() is in chrome-common.sh`);
  return found[0];
}

let sessions: string;
const profile = (name: string) => join(sessions, "chrome-profiles", name);
const mode = (dir: string) => statSync(dir).mode & 0o777;

/** Stand-ins: Chrome's user may write nowhere, and `chown` is written down. */
const STAND_INS = `
as_user() { case "$1" in test) return \${USER_WRITES:-1};; ls) [ "$(stat -c %a "$2")" != 700 ];; *) "$@";; esac; }
chown() { echo "chown $*" >> "$CHOWNED"; return \${CHOWN:-0}; }
CHROME_AS=(as_user); CHROME_RUN_AS=sjs; CHROME_GROUP=sjs
`;

function run(script: string, env: Record<string, string> = {}) {
  const chowned = join(sessions, "chowned");
  writeFileSync(chowned, "");
  const done = spawnSync("bash", ["-c", `set -e\n${STAND_INS}\n${script}`], {
    encoding: "utf8",
    env: {
      ...process.env,
      CHOWNED: chowned,
      SESSION_DIR: join(sessions, "chrome-user-data"),
      PROFILES_DIR: join(sessions, "chrome-profiles"),
      ...env,
    },
  });
  return { status: done.status, chowned: readFileSync(chowned, "utf8") };
}

beforeEach(() => {
  sessions = mkdtempSync(join(tmpdir(), "sjs-apart-"));
  for (const dir of ["chrome-user-data", "chrome-profiles"]) mkdirSync(join(sessions, dir));
  for (const name of ["profile-7", "profile-8", "profile-idle"]) mkdirSync(profile(name));
  for (const dir of [profile("profile-7"), profile("profile-8")]) chmodSync(dir, 0o755);
});

describe("the other accounts' profiles", () => {
  const lock = (current: string, env?: Record<string, string>) =>
    run(`${shellFunction("lock_other_profiles")}\nlock_other_profiles '${current}'`, env);

  it("are root's and closed while Chrome runs on one", () => {
    const { status, chowned } = lock(profile("profile-8"));
    assert.equal(status, 0);
    for (const dir of [
      profile("profile-7"),
      profile("profile-idle"),
      join(sessions, "chrome-user-data"),
    ]) {
      assert.match(chowned, new RegExp(`^chown -h 0:0 .*${dir}$`, "m"));
      assert.equal(mode(dir), 0o700);
    }
    assert.doesNotMatch(chowned, /profile-8/);
    assert.equal(mode(profile("profile-8")), 0o755);
  });

  it("are left alone through a link, and where the user could swap the name", () => {
    symlinkSync("/etc", profile("profile-9"));
    assert.doesNotMatch(lock(profile("profile-8")).chowned, /profile-9/);
    assert.equal(lock(profile("profile-8"), { USER_WRITES: "0" }).chowned, "");
  });

  it("do not stop the launch when the owner can't be changed", () => {
    assert.equal(lock(profile("profile-8"), { CHOWN: "1" }).status, 0);
  });

  it("are closed before each launch, after everything of the user's has ended", () => {
    assert.match(
      common,
      /if ! end_chromes_processes; then\n[^\n]*\n\s+sleep 10\n\s+continue\n\s+fi\n\s+clear_leftovers\n\s+lock_other_profiles "\$UDD"\n\s+case "\$\(profile_state "\$UDD"\)" in/,
    );
  });
});

describe("what the last person left running", () => {
  const end = (pkill: string) =>
    run(
      `${pkill}\nsleep() { :; }\n${shellFunction("end_chromes_processes")}\nend_chromes_processes`,
    );

  it("is ended until there is nothing left", () => {
    const { status, chowned } = end(
      'n=0; pkill() { n=$((n + 1)); echo "try $n" >> "$CHOWNED"; [ $n -lt 4 ]; }',
    );
    assert.equal(status, 0);
    assert.equal(chowned.trim().split("\n").length, 4);
  });

  it("keeps Chrome from starting when it does not end", () => {
    assert.equal(end("pkill() { :; }").status, 1);
  });
});

describe("whether profiles can be closed here", () => {
  const can = (env?: Record<string, string>, before = "") =>
    run(
      `${before}\n${shellFunction("profiles_can_be_locked")}\nif profiles_can_be_locked; then exit 0; else exit 9; fi`,
      env,
    ).status;

  it("is tried, and yes only when Chrome's user is kept out", () => {
    assert.equal(can(), 0);
    assert.equal(can({ CHOWN: "1" }), 9);
    assert.equal(can({ USER_WRITES: "0" }), 9);
    assert.equal(can({}, 'as_user() { [ "$1" != test ]; }'), 9);
  });

  it("is no when Chrome runs as root", () => {
    assert.equal(can({}, "CHROME_AS=()"), 9);
  });
});

describe("the way out", () => {
  it("is the proxy, for loopback and link-local addresses too, before Chrome starts", () => {
    assert.match(
      file("../entrypoint.sh"),
      /^BLOCK_HOME_NETWORK=1$[\s\S]*^source \/chrome-common\.sh$/m,
    );
    assert.match(
      common,
      /^ {2}start_home_proxy\n {2}CHROME_ARGS\+=\(--proxy-server="socks5:\/\/127\.0\.0\.1:\$HOME_PROXY_PORT" --proxy-bypass-list="<-loopback>"\)$/m,
    );
    assert.match(common, /--proxy-server="\$SJS_PROXY_URL" --proxy-bypass-list="<-loopback>"/);
    assert.match(file("../Dockerfile"), /^COPY home-proxy\.ts \/sjs-browser\/home-proxy\.ts$/m);
    assert.match(common, /HOME_PROXY="\$\{HOME_PROXY:-\/sjs-browser\/home-proxy\.ts\}"/);
  });
});

describe("whose browser it is", () => {
  /** The part of the script that decides, with the proxy and the lock stood in for. */
  const decide = (env: Record<string, string>) => {
    const part = /^HOME_NETWORK_CLOSED=0\n[\s\S]*?^fi\n[\s\S]*?^fi$/m.exec(common);
    assert.ok(part);
    return run(
      `start_home_proxy() { SJS_HOME_ADDRESS_FILE="$ADDRESS_FILE"; }; profiles_can_be_locked() { return \${LOCK:-0}; }; CHROME_ARGS=()
      ${part[0]}\necho "$SJS_BROWSER_KEEPS_APART" >> "$CHOWNED"`,
      { SJS_PROXY_URL: "", BLOCK_HOME_NETWORK: "", ADDRESS_FILE: "/tmp/x/address", ...env },
    ).chowned.trim();
  };

  it("is others' too only behind this image's own proxy, with profiles that close", () => {
    assert.equal(decide({ BLOCK_HOME_NETWORK: "1" }), "1");
    assert.equal(decide({ BLOCK_HOME_NETWORK: "1", LOCK: "1" }), "0");
    // The house's own address can't be kept, so nothing refuses it.
    assert.equal(decide({ BLOCK_HOME_NETWORK: "1", ADDRESS_FILE: "" }), "0");
    assert.equal(decide({}), "0");
  });

  it("is the owner's alone behind a proxy of their own, which may lead into the house", () => {
    for (const proxy of ["http://proxy.example:3128", "direct://"]) {
      assert.equal(decide({ BLOCK_HOME_NETWORK: "1", SJS_PROXY_URL: proxy }), "0");
    }
  });
});

describe("what the client tells the server", () => {
  it("is that others can be let in only when the image says so", () => {
    assert.deepEqual(features({ switches: true, env: { SJS_BROWSER_KEEPS_APART: "1" } }), [
      "openProfile",
      "keepsApart",
    ]);
    assert.deepEqual(features({ switches: true, env: { SJS_BROWSER_KEEPS_APART: "0" } }), [
      "openProfile",
    ]);
    assert.deepEqual(features({ switches: false, env: {} }), []);
  });
});

describe("Chrome's flags", () => {
  // Chrome reads only the last --disable-features, so a second one would undo the first.
  it("open no page of Chrome's own that an import takes for a tab", () => {
    const flags = common.match(/^ *"?--disable-features=[^"\s]+/gm) ?? [];
    assert.equal(flags.length, 1);
    assert.match(flags[0], /[=,]WebUIOmniboxPopup(,|$)/);
  });
});

describe("the VNC servers", () => {
  it("listen on no IPv6 address but the container's own", () => {
    const starts = common.match(/x11vnc -display(?:.*\\\n)+/g) ?? [];
    assert.equal(starts.length, 2);
    for (const start of starts) {
      const port = /-rfbport ("[^"]+")/.exec(start)?.[1];
      assert.ok(port);
      assert.ok(start.includes(`-rfbportv6 ${port} `), start);
      assert.ok(start.includes("-listenv6 ::1 "), start);
    }
  });

  it("take no commands from the programs on the screen they show", () => {
    const starts = common.match(/x11vnc -display(?:.*\\\n)+/g) ?? [];
    assert.equal(starts.length, 2);
    for (const start of starts) {
      assert.match(start, / -noremote /);
      assert.match(start, / -novncconnect /);
    }
  });
});

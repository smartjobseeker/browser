/**
 * enrol.sh, run for real with a stand-in `curl` on PATH.
 *
 * The script decides which device key the container starts with, so a mistake
 * in it leaves a device unable to connect, or connected under a key it then
 * loses. The stand-in answers from files the test writes and logs the URL it
 * was asked for; `jq` and the script's own logic are the real ones.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it } from "node:test";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "enrol.sh");
const KEY = `sjs_${"a1".repeat(32)}`;
const KEPT = `sjs_${"b2".repeat(32)}`;
const TOKEN = "ZGV2aWNlOjE3NjA.c2lnbmF0dXJl_-";

let root: string;

const CURL = `#!/bin/bash
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o|-w|-H|--data|--max-time|--retry) [ "$1" = -o ] && out="$2"; [ "$1" = --data ] && printf '%s' "$2" > "$ROOT/curl.data"; shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s' "$url" > "$ROOT/curl.url"
cp "$ROOT/answer.json" "$out"
cat "$ROOT/answer.status"
`;

function answer(status: number, body: unknown): void {
  writeFileSync(join(root, "answer.status"), String(status));
  writeFileSync(join(root, "answer.json"), JSON.stringify(body));
}

function run(env: Record<string, string>) {
  const result = spawnSync("bash", [SCRIPT], {
    env: {
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      ROOT: root,
      SJS_DEVICE_KEY_FILE: join(root, "data", "device-key"),
      ...env,
    },
    encoding: "utf8",
  });
  return { code: result.status, key: result.stdout.trim(), log: result.stderr };
}

const keyFile = () => join(root, "data", "device-key");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "enrol-"));
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(join(root, "bin", "curl"), CURL);
  chmodSync(join(root, "bin", "curl"), 0o755);
  answer(200, { device_key: KEY, api_key_id: 4, name: "Home NAS" });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("enrol.sh", () => {
  it("uses SJS_API_TOKEN when it is set, and asks nobody", () => {
    const r = run({ SJS_API_TOKEN: KEPT, SJS_ENROL_TOKEN: TOKEN });
    assert.equal(r.code, 0);
    assert.equal(r.key, KEPT);
    assert.equal(existsSync(join(root, "curl.url")), false);
  });

  it("trades the token once, keeps the key, and uses it", () => {
    const r = run({
      SJS_ENROL_TOKEN: TOKEN,
      SJS_ENROL_URL: "https://sjs.test/api/mcp/device-enrol",
    });
    assert.equal(r.code, 0, r.log);
    assert.equal(r.key, KEY);
    assert.equal(readFileSync(keyFile(), "utf8").trim(), KEY);
    assert.equal(statSync(keyFile()).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(join(root, "curl.data"), "utf8")), { token: TOKEN });
    assert.match(r.log, /Enrolled as "Home NAS"/);
  });

  it("starts again on the kept key, without the spent token", () => {
    run({ SJS_ENROL_TOKEN: TOKEN, SJS_ENROL_URL: "https://sjs.test/x" });
    rmSync(join(root, "curl.url"));
    answer(409, { error: "This enrolment token was already used." });

    const r = run({ SJS_ENROL_TOKEN: TOKEN, SJS_ENROL_URL: "https://sjs.test/x" });
    assert.equal(r.code, 0, r.log);
    assert.equal(r.key, KEY);
    assert.equal(existsSync(join(root, "curl.url")), false);
  });

  it("finds the enrol address from the tunnel's", () => {
    run({ SJS_ENROL_TOKEN: TOKEN, SJS_SERVER_URL: "wss://sjs.test/tunnel" });
    assert.equal(
      readFileSync(join(root, "curl.url"), "utf8"),
      "https://sjs.test/api/mcp/device-enrol",
    );
  });

  it("says why the server refused, and keeps nothing", () => {
    answer(409, { error: "This enrolment token was already used." });
    const r = run({ SJS_ENROL_TOKEN: TOKEN, SJS_ENROL_URL: "https://sjs.test/x" });
    assert.notEqual(r.code, 0);
    assert.match(r.log, /refused \(409\): This enrolment token was already used/);
    assert.equal(existsSync(keyFile()), false);
  });

  it("refuses an answer that is not a device key", () => {
    answer(200, { device_key: "sjsmcp_nope" });
    const r = run({ SJS_ENROL_TOKEN: TOKEN, SJS_ENROL_URL: "https://sjs.test/x" });
    assert.notEqual(r.code, 0);
    assert.equal(existsSync(keyFile()), false);
  });

  it("refuses a token that could break out of the JSON", () => {
    const r = run({ SJS_ENROL_TOKEN: 'a.b","x":"y', SJS_ENROL_URL: "https://sjs.test/x" });
    assert.notEqual(r.code, 0);
    assert.equal(existsSync(join(root, "curl.url")), false);
  });

  it("fails as before when there is neither a key nor a token", () => {
    const r = run({ SJS_SERVER_URL: "wss://sjs.test/tunnel" });
    assert.notEqual(r.code, 0);
    assert.match(r.log, /SJS_API_TOKEN is required/);
  });
});

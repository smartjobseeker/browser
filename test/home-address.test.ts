/** The address the server sees this device come from reaches the proxy, which refuses it to pages. */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { homeNetwork, leadsHome, publicAddresses } from "../home-proxy.ts";
import { keepHomeAddress } from "../src/browser/home-address.js";

let dir: string;
let file: string;
const refused = (ip: string) => leadsHome([ip], homeNetwork({}, publicAddresses(file)));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "home-address-"));
  file = join(dir, "address");
});
afterEach(() => rmSync(dir, { recursive: true }));

describe("the house's own address on the internet", () => {
  it("is refused once the server has said it, and its neighbour is not", () => {
    assert.equal(refused("203.0.113.9"), false);
    keepHomeAddress("203.0.113.9", file);
    assert.equal(refused("203.0.113.9"), true);
    assert.equal(refused("::ffff:203.0.113.9"), true);
    assert.equal(refused("64:ff9b::cb00:7109"), true);
    assert.equal(refused("203.0.113.10"), false);
  });

  it("follows the house to a new address", () => {
    keepHomeAddress("203.0.113.9", file);
    keepHomeAddress("198.51.100.4", file);
    assert.equal(refused("198.51.100.4"), true);
    assert.equal(refused("203.0.113.9"), false);
  });

  it("keeps the IPv4 address when the next connection is over IPv6", () => {
    keepHomeAddress("203.0.113.9", file);
    keepHomeAddress("2001:db8:7:100::5", file);
    assert.equal(refused("203.0.113.9"), true);
    // The whole range a house usually gets, the router's own address with it.
    assert.equal(refused("2001:db8:7:1ff::1"), true);
    assert.equal(refused("2001:db8:7:200::1"), false);
  });

  it("stays as it was when a server says none, or something else", () => {
    keepHomeAddress("203.0.113.9", file);
    for (const other of [undefined, null, 7, "", "home.example"]) keepHomeAddress(other, file);
    assert.equal(readFileSync(file, "utf8"), "203.0.113.9");
  });

  it("is left alone on an image whose proxy does not read it", () => {
    assert.doesNotThrow(() => keepHomeAddress("203.0.113.9", ""));
  });
});

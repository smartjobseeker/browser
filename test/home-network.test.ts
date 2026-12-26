/**
 * Whoever steers the live view, and any page, stays off the network the device
 * is in: the router, the NAS's own pages. Chrome asks a script about every
 * request (`home_network_pac` in chrome-common.sh), and that script is run
 * here with stand-ins for the two functions Chrome gives it. What Chrome does
 * with the answers was tried in a container; chrome-policies/README.md.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { BlockList, isIPv6 } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const file = (name: string) => readFileSync(fileURLToPath(new URL(name, import.meta.url)), "utf8");
const common = file("../chrome-common.sh");

const ifInet6 = path.join(mkdtempSync(path.join(tmpdir(), "sjs-home-")), "if_inet6");

/** A device with a public IPv6 address, as the kernel lists it, and its own link-local and loopback. */
const IF_INET6 = `20010db800010002021132fffe123456 02 40 00 80     eth0
20010db8000500060000000000000009 02 80 00 80     eth0
fe80000000000000021132fffe123456 02 40 20 80     eth0
00000000000000000000000000000001 01 80 10 80       lo
`;
writeFileSync(ifInet6, IF_INET6);

/** The script as Chrome gets it: out of the shell functions, not out of their text. */
function pac(interfaces = ifInet6): string {
  const found = /^own_ipv6_ranges\(\) \{\n[\s\S]*?^\}$\n^PAC$\n^\}$/m.exec(common);
  assert.ok(found, "home_network_pac() is in chrome-common.sh");
  const run = spawnSync("bash", ["-c", `set -e\n${found[0]}\nhome_network_pac`], {
    encoding: "utf8",
    env: { ...process.env, IF_INET6: interfaces },
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

/** What Chrome is told to do with a request to `host`, which resolves to `addresses`. */
function route(host: string, addresses: string): string {
  const family = (ip: string) => (isIPv6(ip) ? "ipv6" : "ipv4");
  const context = {
    dnsResolveEx: (asked: string) => {
      assert.equal(asked, host.replace(/[[\]]/g, ""));
      return addresses;
    },
    isInNetEx: (ip: string, range: string) => {
      const [net, bits] = range.split("/");
      if (family(net) !== family(ip)) return false;
      const list = new BlockList();
      list.addSubnet(net, Number(bits), family(net));
      return list.check(ip, family(ip));
    },
  };
  return vm.runInNewContext(
    `${pac()};FindProxyForURL("http://x/", ${JSON.stringify(host)})`,
    context,
  );
}

const NOWHERE = "PROXY 127.0.0.1:9";

describe("the home network", () => {
  for (const [host, addresses] of [
    ["192.168.1.1", "192.168.1.1"],
    ["10.0.0.138", "10.0.0.138"],
    ["172.17.0.1", "172.17.0.1"],
    ["100.100.1.2", "100.100.1.2"],
    ["127.0.0.2", "127.0.0.2"],
    ["[fd00:77::10]", "fd00:77::10"],
    ["[fe80::1]", "fe80::1"],
    ["[::1]", "::1"],
    ["router.example", "192.168.1.1"],
    ["both.example", "93.184.215.14;fd00::5"],
    ["nas.example", "2001:db8:1:2::7"],
    ["nas.example", "2001:db8:5:6::7"],
    ["[64:ff9b::c0a8:101]", "64:ff9b::c0a8:101"],
  ]) {
    it(`is out of reach: ${host} at ${addresses}`, () => {
      assert.equal(route(host, addresses), NOWHERE);
    });
  }

  it("a name that gives no address goes nowhere, since the next answer may be a private one", () => {
    assert.equal(route("odd.example", ""), NOWHERE);
  });

  for (const addresses of [
    "93.184.215.14",
    "172.32.0.1",
    "192.169.0.1",
    "100.128.0.1",
    "2606:2800:21f:cb07:6820:80da:af6b:8b2c;93.184.215.14",
    "2001:db8:1:3::7",
  ]) {
    it(`a public site goes out as before: ${addresses}`, () => {
      assert.equal(route("example.com", addresses), "DIRECT");
    });
  }

  it("is out of reach on a device without IPv6 too", () => {
    assert.match(pac("/no/such/file"), /"64:ff9b:1::\/48"\n/);
  });

  it("is blocked in this image, and Chrome is given the script", () => {
    assert.match(
      file("../entrypoint.sh"),
      /^BLOCK_HOME_NETWORK=1$[\s\S]*^source \/chrome-common\.sh$/m,
    );
    // The two ranges Chrome keeps from a proxy script.
    assert.match(
      common,
      /--host-resolver-rules="MAP 127\.\* ~NOTFOUND, MAP 169\.254\.\* ~NOTFOUND, /,
    );
    assert.match(common, /--proxy-pac-url="data:[^"]*\$\(home_network_pac \| base64 -w0\)"/);
  });
});

/**
 * The one way out for the pages in this browser goes to the internet and not
 * into the house the device is in (home-proxy.ts). The proxy runs here for
 * real, with stand-ins for the resolver, the network interfaces and the
 * connection out. What Chrome does with it was tried in a container;
 * chrome-policies/README.md.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { homeNetwork, homeProxy, leadsHome, readRequest, type Interfaces } from "../home-proxy.ts";

/** A device in a house with IPv6: a public address of its own in the house's range, and a VPN. */
const INTERFACES: Interfaces = {
  lo: [
    { address: "127.0.0.1", cidr: "127.0.0.1/8" },
    { address: "::1", cidr: "::1/128" },
  ],
  eth0: [
    { address: "192.168.1.20", cidr: "192.168.1.20/24" },
    { address: "2001:db8:1:2:211:32ff:fe12:3456", cidr: "2001:db8:1:2:211:32ff:fe12:3456/64" },
    { address: "2001:db8:5:6::9", cidr: "2001:db8:5:6::9/128" },
  ],
  eth1: [{ address: "203.0.113.5", cidr: "203.0.113.5/24" }],
  tun0: [{ address: "198.51.100.7", cidr: "198.51.100.7/1" }],
};

describe("what counts as the house", () => {
  const home = homeNetwork(INTERFACES);
  for (const ip of [
    "192.168.1.1",
    "10.0.0.138",
    "172.17.0.1",
    "172.31.255.255",
    "100.100.1.2",
    "127.0.0.1",
    "127.0.0.2",
    "169.254.169.254",
    "0.0.0.0",
    "224.0.0.251",
    "255.255.255.255",
    "::",
    "::1",
    "fd00:77::10",
    "fe80::1",
    "fec0::1",
    "ff02::fb",
    // An IPv4 address in the house, in the ways IPv6 has of writing one.
    "::ffff:192.168.1.1",
    "::ffff:c0a8:101",
    "::ffff:7f00:1",
    "::192.168.1.1",
    "64:ff9b::c0a8:101",
    "2002:c0a8:101::1",
    // The house's public addresses.
    "2001:db8:1:2::7",
    "2001:db8:5:6::7",
    "203.0.113.77",
    "198.51.100.7",
  ]) {
    it(`${ip} does`, () => assert.equal(leadsHome([ip], home), true));
  }
  for (const ip of [
    "93.184.215.14",
    "104.20.23.154",
    "172.32.0.1",
    "192.169.0.1",
    "100.128.0.1",
    "223.255.255.1",
    // Half the internet is not the house, whatever a VPN's interface says.
    "198.51.100.8",
    "::ffff:93.184.215.14",
    "2606:2800:21f:cb07:6820:80da:af6b:8b2c",
    "2001:db8:1:3::7",
    // A site with IPv4 only, on a network with IPv6 only.
    "64:ff9b::5db8:d70e",
  ]) {
    it(`${ip} does not`, () => assert.equal(leadsHome([ip], home), false));
  }
  it("a name with one address outside and one inside does", () => {
    assert.equal(leadsHome(["93.184.215.14", "fd00::5"], home), true);
  });
});

const request = (host: string, port: number) =>
  Buffer.concat([
    Buffer.from([5, 1, 0, 3, host.length]),
    Buffer.from(host),
    Buffer.from([port >> 8, port & 255]),
  ]);

describe("the request", () => {
  it("is read by name, by IPv4 and by IPv6 address", () => {
    assert.deepEqual(readRequest(request("a.example", 443)), {
      command: 1,
      host: "a.example",
      port: 443,
      length: 16,
    });
    assert.equal(
      readRequest(Buffer.from([5, 1, 0, 1, 192, 168, 1, 1, 0, 80]))?.host,
      "192.168.1.1",
    );
    const six = Buffer.from([
      5,
      1,
      0,
      4,
      ...Buffer.from("fd000000000000000000000000000001", "hex"),
      0,
      80,
    ]);
    assert.equal(readRequest(six)?.host, "fd00:0:0:0:0:0:0:1");
  });

  it("waits for the rest, and is refused when it is something else", () => {
    const whole = request("a.example", 443);
    for (let n = 0; n < whole.length; n++) assert.equal(readRequest(whole.subarray(0, n)), null);
    assert.throws(() => readRequest(Buffer.from("GET / HTTP/1.1")));
    assert.throws(() => readRequest(Buffer.from([5, 1, 0, 9, 0, 0])));
  });
});

describe("the proxy", () => {
  let site: Server;
  let proxy: Server;
  let names: Record<string, string[][]>;
  let opened: { addresses: string[]; port: number }[];
  let interfaces: Interfaces;
  let own: string[];
  const clients: Socket[] = [];
  const port = (server: Server) => (server.address() as AddressInfo).port;

  before(async () => {
    site = createServer({ allowHalfOpen: true }, (socket) => {
      socket.on("error", () => {});
      socket.on("data", (chunk) => socket.write(`site got ${chunk}`));
      socket.on("end", () => socket.end("bye"));
    }).listen(0, "127.0.0.1");
    await once(site, "listening");
  });
  after(() => site.close());

  beforeEach(async () => {
    opened = [];
    interfaces = INTERFACES;
    own = [];
    names = { "site.example": [["93.184.215.14"]] };
    proxy = homeProxy({
      // Each lookup takes the next answer, so a second one would be seen.
      resolve: async (host) => {
        const answers = names[host];
        if (!answers?.length) throw new Error("ENOTFOUND");
        return answers.length > 1 ? answers.shift()! : answers[0];
      },
      interfaces: () => interfaces,
      own: () => own,
      open: (addresses, at) => {
        opened.push({ addresses, port: at });
        return connect({ port: port(site), host: "127.0.0.1", allowHalfOpen: true });
      },
    }).listen(0, "127.0.0.1");
    await once(proxy, "listening");
  });
  afterEach(() => {
    for (const client of clients.splice(0)) client.destroy();
    proxy.close();
  });

  /** A client that keeps everything it is sent. */
  function client(): {
    socket: Socket;
    got(bytes: number): Promise<Buffer>;
    closed: Promise<unknown>;
  } {
    const socket = connect({ port: port(proxy), host: "127.0.0.1", allowHalfOpen: true });
    clients.push(socket);
    let all = Buffer.alloc(0);
    socket.on("data", (chunk) => (all = Buffer.concat([all, chunk as Buffer])));
    socket.on("error", () => {});
    const closed = once(socket, "end");
    return {
      socket,
      closed,
      got: async (bytes) => {
        while (all.length < bytes)
          await once(socket, "data", { signal: AbortSignal.timeout(2000) });
        return all;
      },
    };
  }

  /** The code the proxy answers a request with. */
  async function ask(host: string, at = 80): Promise<number> {
    const { socket, got } = client();
    socket.write(Buffer.concat([Buffer.from([5, 1, 0]), request(host, at)]));
    return (await got(12))[3];
  }

  it("passes bytes both ways to a site, to the address it checked", async () => {
    const { socket, got } = client();
    socket.write(Buffer.from([5, 1, 0]));
    assert.deepEqual([...(await got(2))], [5, 0]);
    // The first of the page's own bytes come right behind the request.
    socket.write(Buffer.concat([request("site.example", 443), Buffer.from("hello")]));
    assert.equal((await got(12 + 14)).subarray(12).toString(), "site got hello");
    assert.deepEqual(opened, [{ addresses: ["93.184.215.14"], port: 443 }]);
    socket.end();
    assert.equal((await got(12 + 17)).subarray(26).toString(), "bye");
  });

  it("takes a request that arrives byte by byte", async () => {
    const { socket, got } = client();
    socket.setNoDelay(true);
    for (const byte of Buffer.concat([Buffer.from([5, 1, 0]), request("site.example", 80)])) {
      socket.write(Buffer.from([byte]));
      await new Promise((r) => setImmediate(r));
    }
    assert.equal((await got(12))[3], 0);
  });

  for (const host of ["192.168.1.1", "[fd00::1]", "fd00::1", "::ffff:192.168.1.1", "127.0.0.1"]) {
    it(`connects to nothing for ${host}`, async () => {
      assert.equal(await ask(host), 2);
      assert.deepEqual(opened, []);
    });
  }

  it("connects to nothing for a name that leads into the house", async () => {
    names["nas.example"] = [["192.168.1.9"]];
    names["both.example"] = [["93.184.215.14", "192.168.1.9"]];
    assert.equal(await ask("nas.example"), 2);
    assert.equal(await ask("both.example"), 2);
    assert.deepEqual(opened, []);
  });

  it("does not look a name up twice: the next answer may be in the house", async () => {
    names["rebind.example"] = [["93.184.215.14"], ["192.168.1.1"]];
    assert.equal(await ask("rebind.example"), 0);
    assert.deepEqual(opened, [{ addresses: ["93.184.215.14"], port: 80 }]);
    assert.equal(await ask("rebind.example"), 2);
    assert.equal(opened.length, 1);
  });

  it("knows an address the device was given after it started", async () => {
    names["house.example"] = [["2001:db8:9:9::1"]];
    assert.equal(await ask("house.example"), 0);
    interfaces = { eth0: [{ address: "2001:db8:9:9::2", cidr: "2001:db8:9:9::2/64" }] };
    assert.equal(await ask("house.example"), 2);
  });

  it("says no to the house's own address, from when it is known", async () => {
    names["router.example"] = [["203.0.114.9"]];
    assert.equal(await ask("router.example"), 0);
    own = ["203.0.114.9"];
    assert.equal(await ask("router.example"), 2);
  });

  it("says no to an unknown name, a name without an address and another command", async () => {
    names["empty.example"] = [[]];
    assert.equal(await ask("unknown.example"), 4);
    assert.equal(await ask("empty.example"), 4);
    const { socket, got } = client();
    socket.write(Buffer.from([5, 1, 0, 5, 3, 0, 1, 1, 1, 1, 1, 0, 80]));
    assert.equal((await got(12))[3], 7);
    assert.deepEqual(opened, []);
  });

  it("hangs up on what is not SOCKS5, and goes on for the next", async () => {
    const { socket, closed } = client();
    socket.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
    await closed;
    assert.equal(await ask("site.example"), 0);
  });

  it("reports a site that does not answer", async () => {
    const lonely = homeProxy({
      resolve: async () => ["93.184.215.14"],
      interfaces: () => ({}),
      open: () => connect({ port: 1, host: "127.0.0.1" }),
    }).listen(0, "127.0.0.1");
    await once(lonely, "listening");
    const socket = connect(port(lonely), "127.0.0.1");
    clients.push(socket);
    socket.write(Buffer.concat([Buffer.from([5, 1, 0]), request("site.example", 80)]));
    let all = Buffer.alloc(0);
    for await (const chunk of socket) all = Buffer.concat([all, chunk]);
    assert.equal(all[3], 5);
    lonely.close();
  });
});

describe("the program", () => {
  it("runs on plain node, as the image starts it, and refuses the house", async () => {
    const at = 20_000 + Math.floor(Math.random() * 20_000);
    const file = fileURLToPath(new URL("../home-proxy.ts", import.meta.url));
    const program = spawn("node", [file, String(at)], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      await once(program.stdout, "data");
      const socket = connect(at, "127.0.0.1");
      socket.write(Buffer.concat([Buffer.from([5, 1, 0]), request("localhost", 80)]));
      let all = Buffer.alloc(0);
      while (all.length < 12) all = Buffer.concat([all, (await once(socket, "data"))[0] as Buffer]);
      assert.equal(all[3], 2);
      socket.destroy();
    } finally {
      program.kill();
    }
  });
});

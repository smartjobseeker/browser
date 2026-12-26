/**
 * The only way out for the pages in this browser: a SOCKS5 proxy inside the
 * container that connects to the internet and to nothing in the house.
 *
 * Whoever steers the live view can type any address, and on a shared device
 * that is not only the owner. Chrome runs inside the owner's network, so
 * without this their router and the rest of the house opened as from the sofa.
 *
 * It replaces a proxy script (PAC) that looked a name up and then let Chrome
 * connect by itself. Chrome looked the name up again, so a domain could answer
 * with a public address for the check and one in the house for the connection.
 * Here one lookup serves both: the address that was checked is the address
 * that is connected to. And when this program is not running nothing loads,
 * where a script that failed to load let everything through.
 *
 * SOCKS5 and not HTTP, because then this never touches what a site sees:
 * Chrome's own bytes go over the connection, as they did without a proxy.
 *
 * Started by chrome-common.sh ("The home network"), as a user of its own. Plain
 * `node` runs it, so only types that can be stripped.
 */

import { lookup } from "node:dns/promises";
import { readFileSync } from "node:fs";
import { BlockList, connect, createServer, isIP, type Server, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { pathToFileURL } from "node:url";

/** Private, shared, loopback, link-local, multicast and reserved. */
const HOME_IPV4 = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.168.0.0/16",
  "224.0.0.0/3",
];
/** The same for IPv6, and the old tunnels that carry an IPv4 address (6to4, Teredo). */
const HOME_IPV6 = [
  "::/96",
  "64:ff9b:1::/48",
  "2001::/32",
  "2002::/16",
  "fc00::/7",
  "fe80::/9",
  "ff00::/8",
];

type Family = "ipv4" | "ipv6";
const familyOf = (ip: string): Family => (isIP(ip) === 6 ? "ipv6" : "ipv4");

/** What the machine's own network interfaces say, as `os.networkInterfaces()` gives it. */
export type Interfaces = Record<string, { address: string; cidr: string | null }[] | undefined>;

/**
 * A list per family: in one list Node holds an IPv4 address against the IPv6
 * ranges too, and "::/96" then matches every IPv4 address there is.
 */
export type HomeNetwork = Record<Family, BlockList>;

/**
 * Everything that is not the internet. The interfaces are part of it: with
 * IPv6 the machines in a house have public addresses, in the range this one is
 * in, and some networks hand out public IPv4 addresses. `own` is where the house
 * is on the internet: a router may show its own page there to whoever asks from
 * inside.
 */
export function homeNetwork(interfaces: Interfaces, own: string[] = []): HomeNetwork {
  const home = { ipv4: new BlockList(), ipv6: new BlockList() };
  for (const range of HOME_IPV4) {
    const [net, bits] = range.split("/");
    home.ipv4.addSubnet(net, Number(bits), "ipv4");
    // The same address as a network that only has IPv6 writes it (NAT64).
    home.ipv6.addSubnet(`64:ff9b::${net}`, 96 + Number(bits), "ipv6");
  }
  for (const range of HOME_IPV6) {
    const [net, bits] = range.split("/");
    home.ipv6.addSubnet(net, Number(bits), "ipv6");
  }
  for (const { address, cidr } of Object.values(interfaces).flatMap((list) => list ?? [])) {
    // In a range above already, such as the loopback address.
    if (leadsHome([address], home)) continue;
    const family = familyOf(address);
    const said = Number(cidr?.split("/")[1] ?? (family === "ipv6" ? 128 : 32));
    // An IPv6 address handed out one by one says /128; the house's range is a
    // /64. And a VPN's interface may claim half the internet: not the house.
    const bits = family === "ipv6" ? Math.min(said, 64) : said;
    if (bits >= (family === "ipv6" ? 32 : 16)) home[family].addSubnet(address, bits, family);
    else home[family].addAddress(address, family);
  }
  for (const address of own) {
    if (familyOf(address) === "ipv6") {
      // The range a house usually gets, for the router's address is another one in it.
      home.ipv6.addSubnet(address, 56, "ipv6");
    } else {
      home.ipv4.addAddress(address, "ipv4");
      home.ipv6.addAddress(`64:ff9b::${address}`, "ipv6");
    }
  }
  return home;
}

/** Whether one of these is in the house. A name that leads to both does not count as outside. */
export function leadsHome(addresses: string[], home: HomeNetwork): boolean {
  return addresses.some((ip) => {
    const family = familyOf(ip);
    if (home[family].check(ip, family)) return true;
    // "::ffff:192.168.1.1" is read as the IPv4 address it holds.
    return family === "ipv6" && home.ipv4.check(ip, family);
  });
}

/**
 * Where the house is on the internet, as the runtime wrote it down
 * (src/browser/home-address.ts). Nothing until the server has said it. A file
 * that is there and can't be read throws, and then nothing loads.
 */
export function publicAddresses(file: string | undefined): string[] {
  if (!file) return [];
  try {
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((address) => isIP(address));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

export interface HomeProxyDeps {
  /** Every address of a name. */
  resolve(host: string): Promise<string[]>;
  interfaces(): Interfaces;
  /** Where the house is on the internet. */
  own(): string[];
  /** Connect to the first of these that answers. */
  open(addresses: string[], port: number): Socket;
}

const RESOLVED_FOR_MS = 60_000;
const RESOLVED_MAX = 1000;

/** The system's resolver, remembered for a minute as Chrome does for itself. */
function resolver(): (host: string) => Promise<string[]> {
  const known = new Map<string, { until: number; addresses: string[] }>();
  return async (host) => {
    const hit = known.get(host);
    if (hit && hit.until > Date.now()) return hit.addresses;
    const addresses = (await lookup(host, { all: true })).map(({ address }) => address);
    if (known.size >= RESOLVED_MAX) known.clear();
    known.set(host, { until: Date.now() + RESOLVED_FOR_MS, addresses });
    return addresses;
  };
}

function open(addresses: string[], port: number): Socket {
  const found = addresses.map((address) => ({ address, family: isIP(address) }));
  return connect({
    // Never looked up again: `lookup` below answers with what was checked.
    host: addresses.length === 1 ? addresses[0] : "checked.invalid",
    port,
    allowHalfOpen: true,
    autoSelectFamily: true,
    autoSelectFamilyAttemptTimeout: 500,
    lookup: (_host, options, done) => {
      if (options.all) done(null, found);
      else done(null, found[0].address, found[0].family);
    },
  });
}

const SOCKS = 5;
const REPLY = { ok: 0, refused: 2, unreachable: 4, failed: 5, onlyConnect: 7 };
const reply = (code: number) => Buffer.from([SOCKS, code, 0, 1, 0, 0, 0, 0, 0, 0]);
/** The longest greeting and the longest request, together. */
const HANDSHAKE_MAX = 600;
const HANDSHAKE_MS = 30_000;

interface Request {
  command: number;
  host: string;
  port: number;
  length: number;
}

/** The request in these bytes, or null while there is more to come. Throws when it is none. */
export function readRequest(bytes: Buffer): Request | null {
  if (bytes.length < 5) return null;
  if (bytes[0] !== SOCKS) throw new Error("not SOCKS5");
  const kind = bytes[3];
  const sizes: Record<number, number> = { 1: 4, 3: 1 + bytes[4], 4: 16 };
  const size = sizes[kind];
  if (size === undefined) throw new Error("unknown kind of address");
  const length = 4 + size + 2;
  if (bytes.length < length) return null;
  const field = bytes.subarray(4, 4 + size);
  const host =
    kind === 3
      ? field.subarray(1).toString("latin1")
      : kind === 1
        ? [...field].join(".")
        : Array.from({ length: 8 }, (_, i) => field.readUInt16BE(i * 2).toString(16)).join(":");
  return { command: bytes[1], host, port: bytes.readUInt16BE(4 + size), length };
}

async function serve(client: Socket, deps: HomeProxyDeps): Promise<void> {
  const refuse = (code: number) => {
    client.end(reply(code));
    client.resume(); // read on, or the other side's goodbye is never noticed
  };
  client.setNoDelay(true);
  client.setTimeout(HANDSHAKE_MS, () => client.destroy());

  // Read by hand and not as a stream, so what Chrome sends after the request
  // stays where it is until there is a connection to pipe it to.
  let bytes = Buffer.alloc(0);
  const more = async () => {
    for (;;) {
      const chunk = client.read() as Buffer | null;
      if (chunk) {
        bytes = Buffer.concat([bytes, chunk]);
        if (bytes.length > HANDSHAKE_MAX) throw new Error("handshake too long");
        return;
      }
      if (client.destroyed || client.readableEnded) throw new Error("gone");
      await new Promise<void>((wake) => {
        const done = () => {
          for (const event of ["readable", "end", "close"]) client.off(event, done);
          wake();
        };
        for (const event of ["readable", "end", "close"]) client.on(event, done);
      });
    }
  };

  while (bytes.length < 2 || bytes.length < 2 + bytes[1]) {
    await more();
    if (bytes[0] !== SOCKS) throw new Error("not SOCKS5");
  }
  bytes = bytes.subarray(2 + bytes[1]);
  client.write(Buffer.from([SOCKS, 0])); // nobody has to sign in

  let request = readRequest(bytes);
  while (!request) {
    await more();
    request = readRequest(bytes);
  }
  if (request.command !== 1) return refuse(REPLY.onlyConnect);

  const host = request.host.replace(/^\[|\]$/g, "");
  let addresses: string[];
  try {
    addresses = isIP(host) ? [host] : await deps.resolve(host);
  } catch {
    return refuse(REPLY.unreachable);
  }
  if (addresses.length === 0) return refuse(REPLY.unreachable);
  // Asked for every connection: an address may have been handed out since.
  if (leadsHome(addresses, homeNetwork(deps.interfaces(), deps.own())))
    return refuse(REPLY.refused);
  if (client.destroyed) return;

  const site = deps.open(addresses, request.port);
  site.setNoDelay(true);
  site.setKeepAlive(true, 60_000);
  client.once("close", () => site.destroy());
  site.once("close", () => client.destroy());
  let connected = false;
  site.on("error", () => {
    if (connected) client.destroy();
    else refuse(REPLY.failed);
  });
  site.once("connect", () => {
    connected = true;
    client.setTimeout(0);
    client.write(reply(REPLY.ok));
    const early = bytes.subarray(request.length);
    if (early.length > 0) site.write(early);
    client.pipe(site);
    site.pipe(client);
  });
}

export function homeProxy(deps: Partial<HomeProxyDeps> = {}): Server {
  const all: HomeProxyDeps = {
    resolve: resolver(),
    interfaces: networkInterfaces,
    own: () => [],
    open,
    ...deps,
  };
  return createServer({ allowHalfOpen: true, pauseOnConnect: false }, (client) => {
    client.on("error", () => client.destroy());
    // Whatever goes wrong before there is a connection, there is none.
    serve(client, all).catch(() => client.destroy());
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2]);
  const server = homeProxy({ own: () => publicAddresses(process.argv[3]) });
  server.on("error", (err) => {
    console.error(`[Home network] The proxy could not start: ${err.message}`);
    process.exit(1);
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`[Home network] Pages go out through 127.0.0.1:${port}, and not into the house`);
  });
}

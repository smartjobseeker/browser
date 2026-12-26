/**
 * The house's address on the internet, for the proxy that keeps pages out of the
 * house (home-proxy.ts). A router may show its own page there to whoever asks
 * from inside, and nothing in the container knows the address. The server does:
 * it is where this connection comes from.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { log } from "./log.js";

/**
 * Keep the address where the proxy reads it. `file` comes from an image whose
 * proxy does (chrome-common.sh). One line per family: a connection over IPv6
 * says nothing about the IPv4 address, so the one before stays.
 */
export function keepHomeAddress(
  seenFrom: unknown,
  file: string | undefined = process.env.SJS_HOME_ADDRESS_FILE,
): void {
  if (!file || typeof seenFrom !== "string" || !isIP(seenFrom)) return;
  let known: string[] = [];
  try {
    known = readFileSync(file, "utf8").split("\n");
  } catch {
    // The first one.
  }
  const other = known.filter((address) => isIP(address) && isIP(address) !== isIP(seenFrom));
  try {
    // In one step, so the proxy never reads half of it.
    writeFileSync(`${file}.new`, [...other, seenFrom].join("\n"), { mode: 0o644 });
    renameSync(`${file}.new`, file);
  } catch (err) {
    log(`ERROR: The house's own address could not be kept: ${String(err)}`);
  }
}

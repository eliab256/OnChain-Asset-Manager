// The client of a request for the rate limit (api.md §7, "Accesso"): the IPv4 address, or the /64 prefix of an IPv6
// one. A single customer usually gets a whole IPv6 /64, so a key on the full address could be changed at every request.
import { isIPv4, isIPv6 } from "node:net";

/** Expands an IPv6 address to its 8 groups of 4 hex digits ("2001:db8::1" → 2001, 0db8, 0, …, 1). */
function ipv6Groups(ip: string): string[] {
  const [head = "", tail] = ip.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const missing = 8 - left.length - right.length;
  const groups = tail === undefined ? left : [...left, ...Array<string>(missing).fill("0"), ...right];
  return groups.map((group) => group.toLowerCase().padStart(4, "0"));
}

/**
 * Rate-limit key of an address as Express gives it in req.ip (TRUST_PROXY decides whether X-Forwarded-For counts).
 * @returns "1.2.3.4" for IPv4 (also when written as ::ffff:1.2.3.4), "2001:0db8:0000:0001::/64" for IPv6, "unknown"
 *   when the socket has no address (it was closed): such requests share one key.
 */
export function clientKey(ip: string | undefined): string {
  if (ip === undefined || ip === "") return "unknown";
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  if (mapped !== undefined && isIPv4(mapped)) return mapped;
  if (isIPv4(ip)) return ip;
  // A zone id (fe80::1%eth0) is local to the host: it does not identify a client.
  const bare = ip.split("%")[0] ?? ip;
  if (!isIPv6(bare)) return "unknown";
  return `${ipv6Groups(bare).slice(0, 4).join(":")}::/64`;
}

/**
 * The /48 network of an IPv6 address ("2001:0db8:0001::/48"), undefined for IPv4 and unknown addresses. A customer
 * often gets a whole /48, that is 65,536 /64 keys: this second key keeps it one client for the rate limit.
 */
export function networkKey(ip: string | undefined): string | undefined {
  const key = clientKey(ip);
  if (!key.endsWith("::/64")) return undefined;
  return `${key.split(":").slice(0, 3).join(":")}::/48`;
}

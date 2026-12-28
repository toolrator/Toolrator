import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/** True when a literal IPv4 address is local, private, link-local, unspecified, CGNAT, multicast, or reserved. */
function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  return (
    a === 0 || // 0.0.0.0/8 ("this host on this network")
    a === 10 || // 10.0.0.0/8 RFC 1918
    a === 127 || // 127.0.0.0/8 loopback
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 CGNAT
    (a === 169 && b === 254) || // 169.254.0.0/16 link-local & cloud metadata
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12 RFC 1918
    (a === 192 && b === 168) || // 192.168.0.0/16 RFC 1918
    a >= 224 // multicast & reserved (224.0.0.0/4+)
  );
}

/** True when a literal IPv4 or IPv6 address must not be reached as a remote public target. */
export function isPrivateIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const version = isIP(ip);
  if (version === 4) return isPrivateIpv4(ip);
  if (version !== 6) return false;

  if (ip === "::" || ip === "::1") return true;
  // IPv4-mapped IPv6 in dotted form (::ffff:127.0.0.1)
  const v4Dotted = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Dotted) return isPrivateIpv4(v4Dotted[1]);
  // IPv4-mapped IPv6 in hex form (::ffff:7f00:1)
  const v4Hex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (v4Hex) {
    const hi = parseInt(v4Hex[1], 16);
    const lo = parseInt(v4Hex[2], 16);
    return isPrivateIpv4(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
  }
  // Unique local fc00::/7, link-local fe80::/10, multicast ff00::/8
  const first = parseInt(ip.split(":")[0] || "0", 16);
  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xffc0) === 0xfe80) return true;
  if ((first & 0xff00) === 0xff00) return true;
  return false;
}

/**
 * Fast synchronous check on a URL's hostname: blocks invalid URLs, localhost,
 * local/metadata hostnames, and literal private/loopback/link-local IPs.
 */
export function isPrivateHost(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  } catch {
    return true;
  }
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "local" ||
    host.endsWith(".local") ||
    host === "metadata.google.internal"
  ) {
    return true;
  }
  if (isIP(host) !== 0) return isPrivateIp(host);
  return false;
}

/**
 * Full public-target check: runs the synchronous hostname/IP check and also
 * resolves domain names via DNS so hostnames pointing to private IPs (e.g.
 * localtest.me or nip.io) are blocked. DNS failures return false so normal
 * connection handling reports the host as unreachable.
 */
export async function isBlockedPrivateTarget(url: string): Promise<boolean> {
  if (isPrivateHost(url)) return true;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  } catch {
    return true;
  }
  if (isIP(host) !== 0) return false;
  try {
    const records = await lookup(host, { all: true });
    return records.some((r) => isPrivateIp(r.address));
  } catch {
    return false;
  }
}

// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/geo-perimeter/cloudflare`
 * Purpose: Official Cloudflare IPv4/IPv6 proxy CIDRs (overridable via `trustedProxyCidrs`), IP normalizers, and fail-closed client IP extractor.
 * Scope: Node.js server-only (uses `node:net`).
 * Invariants:
 *   - TRUST_GATE: `cf-connecting-ip` and `cf-ipcountry` are trusted only when `trustCloudflareHeaders` is true (default), at least one public peer header is present, and every present public peer header matches Cloudflare CIDRs. Missing peer headers fail closed.
 *   - NO_CF_EDGE_FALLBACK: verified CF peers with missing or non-public `cf-connecting-ip` never fall back to Cloudflare's edge IP.
 *   - NO_RAW_IP_LOGS: callers must never log raw IPs returned by `extractPublicClientIp`.
 * Side-effects: none
 * @public
 */

import { isIP } from "node:net";

/** Date the CIDR lists below were fetched and verified against cloudflare.com/ips-v4 and ips-v6. */
export const CLOUDFLARE_CIDRS_VERIFIED_AT = "2026-12-28";

/**
 * Official Cloudflare IPv4 proxy egress CIDRs (fetched 2026-12-28 from
 * https://www.cloudflare.com/ips-v4). Fails closed if Cloudflare adds a new range.
 */
export const CLOUDFLARE_IPV4_CIDRS = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
] as const;

/**
 * Official Cloudflare IPv6 proxy egress CIDRs (fetched 2026-12-28 from
 * https://www.cloudflare.com/ips-v6). Fails closed if Cloudflare adds a new range.
 */
export const CLOUDFLARE_IPV6_CIDRS = [
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
] as const;

const ISO2_RE = /^[A-Z]{2}$/;
const HEXTET_RE = /^[0-9a-f]{1,4}$/;
const IGNORED_CF_COUNTRY_CODES = new Set(["XX", "T1"]);

function ipv4ToUint32(ip: string): number | null {
  if (isIP(ip) !== 4) return null;
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  const [a, b, c, d] = parts as [number, number, number, number];
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

function expandIpv6Hextets(ip: string): number[] | null {
  if (ip.includes(".")) return null;
  const parts = ip.split("::");
  if (parts.length > 2) return null;
  if (parts.length === 2) {
    const leftRaw = parts[0] ?? "";
    const rightRaw = parts[1] ?? "";
    const left = leftRaw ? leftRaw.split(":") : [];
    const right = rightRaw ? rightRaw.split(":") : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    const full = [...left, ...Array<string>(missing).fill("0"), ...right];
    if (full.length !== 8 || full.some((g) => !HEXTET_RE.test(g))) return null;
    return full.map((g) => Number.parseInt(g, 16));
  }
  const groups = ip.split(":");
  if (groups.length !== 8 || groups.some((g) => !HEXTET_RE.test(g))) {
    return null;
  }
  return groups.map((g) => Number.parseInt(g, 16));
}

function expandDottedTailIpv6Hextets(lower: string): {
  readonly hextets: number[];
  readonly tail: string;
} | null {
  const lastColon = lower.lastIndexOf(":");
  if (lastColon === -1) return null;
  const tail = lower.slice(lastColon + 1);
  const ipv4Num = ipv4ToUint32(tail);
  if (ipv4Num === null) return null;
  const prefixPart = lower.slice(0, lastColon);
  // Always keep `:0:0` so `prefix::a.b.c.d` preserves `::` as `prefix::0:0`.
  const hextets = expandIpv6Hextets(`${prefixPart}:0:0`);
  if (!hextets) return null;
  hextets[6] = (ipv4Num >>> 16) & 0xffff;
  hextets[7] = ipv4Num & 0xffff;
  return { hextets, tail };
}

function ipv6ToBigInt(ip: string): bigint | null {
  const lower = ip.toLowerCase();
  const hextets = expandIpv6Hextets(lower) ?? expandDottedTailIpv6Hextets(lower)?.hextets ?? null;
  if (!hextets) return null;
  let value = 0n;
  for (const h of hextets) {
    value = (value << 16n) | BigInt(h);
  }
  return value;
}

/** Predicate over normalized IP literals built from a fixed CIDR list. */
export type TrustedProxyMatcher = (ip: string | null | undefined) => boolean;

const matcherCache = new WeakMap<readonly string[], TrustedProxyMatcher>();

/**
 * Compile IPv4 and/or IPv6 CIDRs (e.g. `"203.0.113.0/24"`, `"2001:db8::/32"`) into a matcher.
 * Throws `TypeError("invalid_trusted_proxy_cidr:<cidr>")` on a malformed entry so a bad config fails at construction.
 * Cached per array instance.
 */
export function createTrustedProxyMatcher(cidrs: readonly string[]): TrustedProxyMatcher {
  const cached = matcherCache.get(cidrs);
  if (cached) return cached;
  const v4: { readonly network: number; readonly mask: number }[] = [];
  const v6: { readonly network: bigint; readonly mask: bigint }[] = [];
  for (const raw of cidrs) {
    const cidr = raw.trim();
    const slash = cidr.indexOf("/");
    const addr = slash === -1 ? "" : cidr.slice(0, slash);
    const prefixRaw = slash === -1 ? "" : cidr.slice(slash + 1);
    const prefix = /^[0-9]{1,3}$/.test(prefixRaw) ? Number.parseInt(prefixRaw, 10) : Number.NaN;
    const family = isIP(addr);
    if (family === 4 && prefix >= 0 && prefix <= 32) {
      const ipNum = ipv4ToUint32(addr) as number;
      const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
      v4.push({ network: (ipNum & mask) >>> 0, mask });
      continue;
    }
    const ipNum = family === 6 ? ipv6ToBigInt(addr) : null;
    if (ipNum !== null && prefix >= 0 && prefix <= 128) {
      const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(128 - prefix);
      v6.push({ network: ipNum & mask, mask });
      continue;
    }
    throw new TypeError(`invalid_trusted_proxy_cidr:${cidr}`);
  }
  const matcher: TrustedProxyMatcher = (raw) => {
    const ip = normalizeIp(raw);
    if (!ip) return false;
    const family = isIP(ip);
    if (family === 4) {
      const num = ipv4ToUint32(ip);
      return num !== null && v4.some(({ network, mask }) => (num & mask) >>> 0 === network);
    }
    if (family === 6) {
      const num = ipv6ToBigInt(ip);
      return num !== null && v6.some(({ network, mask }) => (num & mask) === network);
    }
    return false;
  };
  matcherCache.set(cidrs, matcher);
  return matcher;
}

const CLOUDFLARE_CIDRS: readonly string[] = [...CLOUDFLARE_IPV4_CIDRS, ...CLOUDFLARE_IPV6_CIDRS];
let cloudflareMatcher: TrustedProxyMatcher | null = null;

function getCloudflareMatcher(): TrustedProxyMatcher {
  if (cloudflareMatcher === null) cloudflareMatcher = createTrustedProxyMatcher(CLOUDFLARE_CIDRS);
  return cloudflareMatcher;
}

/**
 * Normalize an IP literal: trim whitespace, strip IPv6 brackets, and unwrap canonical
 * and non-canonical dotted/hex IPv4-mapped IPv6 addresses (`::ffff:172.64.1.1`, `0:0::ffff:10.0.0.1`, `::ffff:ac40:0101`).
 */
export function normalizeIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let ip = raw.trim();
  if (!ip) return null;
  if (ip.startsWith("[") && ip.endsWith("]")) {
    ip = ip.slice(1, -1).trim();
  }
  const lower = ip.toLowerCase();
  const family = isIP(lower);
  if (family === 4) return lower;
  if (family !== 6) return null;

  const dotted = expandDottedTailIpv6Hextets(lower);
  if (dotted) {
    const { hextets, tail } = dotted;
    if (
      hextets[0] === 0 &&
      hextets[1] === 0 &&
      hextets[2] === 0 &&
      hextets[3] === 0 &&
      hextets[4] === 0 &&
      hextets[5] === 0xffff
    ) {
      return tail;
    }
    return lower;
  }

  const hextets = expandIpv6Hextets(lower);
  if (
    hextets &&
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  ) {
    const hi = hextets[6] as number;
    const lo = hextets[7] as number;
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return lower;
}

/** Return true iff `raw` normalizes to an address inside Cloudflare's published IPv4 or IPv6 CIDRs. */
export function isCloudflarePeerIp(raw: string | null | undefined): boolean {
  return getCloudflareMatcher()(raw);
}

function isPrivateOrNonPublicIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 127) return true; // Loopback
  if (a === 169 && b === 254) return true; // Link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

const MAX_XFF_HOPS = 64;

function isPrivateOrNonPublicIpv6(ip: string): boolean {
  const num = ipv6ToBigInt(ip);
  if (num === null) return true; // Fail closed on unparseable literals.
  if (num === 0n) return true; // ::/128 unspecified
  if (num === 1n) return true; // ::1/128 loopback
  if (num >> 32n === 0n) return true; // ::/96 deprecated IPv4-compatible
  if (num >> 121n === 0x7en) return true; // fc00::/7 ULA
  if (num >> 118n === 0x3fan) return true; // fe80::/10 link-local
  if (num >> 120n === 0xffn) return true; // ff00::/8 multicast
  return false;
}

/** Return the normalized public IP string, or null for invalid/private/loopback/CGNAT/link-local/ULA addresses. */
export function isPublicIp(raw: string | null | undefined): string | null {
  const ip = normalizeIp(raw);
  if (!ip) return null;
  const family = isIP(ip);
  if (family === 4) {
    return isPrivateOrNonPublicIpv4(ip) ? null : ip;
  }
  if (family === 6) {
    return isPrivateOrNonPublicIpv6(ip) ? null : ip;
  }
  return null;
}

type PeerAccept = (raw: string | null | undefined) => string | null;

function extractRightmostPeerXff(headers: Pick<Headers, "get">, accept: PeerAccept): string | null {
  const xff = headers.get("x-forwarded-for");
  if (!xff) return null;
  let end = xff.length;
  for (let hops = 0; hops < MAX_XFF_HOPS && end > 0; hops += 1) {
    const comma = xff.lastIndexOf(",", end - 1);
    const candidate = accept(xff.slice(comma + 1, end));
    if (candidate) return candidate;
    if (comma === -1) break;
    end = comma;
  }
  return null;
}

export interface ClientIpTrustOptions {
  readonly trustCloudflareHeaders?: boolean | undefined;
  /** Replaces the default Cloudflare CIDRs (IPv4 and/or IPv6). */
  readonly trustedProxyCidrs?: readonly string[] | undefined;
}

/**
 * Trust-aware client IP extractor preserving `isCfPeer` for `NO_CF_EDGE_FALLBACK`.
 * Premise (PEER_HEADERS_FROM_EDGE): the ingress overwrites `x-real-ip` / `x-forwarded-for` with the TCP peer.
 */
export function extractClientIpWithTrust(
  headers: Pick<Headers, "get">,
  options?: ClientIpTrustOptions,
): { readonly ip: string | null; readonly isCfPeer: boolean } {
  const trustCloudflareHeaders = options?.trustCloudflareHeaders ?? true;
  const isTrustedPeer = options?.trustedProxyCidrs
    ? createTrustedProxyMatcher(options.trustedProxyCidrs)
    : getCloudflareMatcher();
  if (!trustCloudflareHeaders) {
    const realPublic = isPublicIp(headers.get("x-real-ip"));
    return { ip: realPublic ?? extractRightmostPeerXff(headers, isPublicIp), isCfPeer: false };
  }
  // A peer header counts when it is public, or when it sits inside the trusted CIDRs (a fork's private-range proxy),
  // so a trusted private proxy is verified instead of collapsing every visitor to `internal`.
  const acceptPeer: PeerAccept = (raw) => {
    const publicIp = isPublicIp(raw);
    if (publicIp) return publicIp;
    const ip = normalizeIp(raw);
    return ip !== null && isTrustedPeer(ip) ? ip : null;
  };
  const realIp = acceptPeer(headers.get("x-real-ip"));
  const xffIp = extractRightmostPeerXff(headers, acceptPeer);

  const realIsCf = realIp !== null && isTrustedPeer(realIp);
  const xffIsCf = xffIp !== null && isTrustedPeer(xffIp);
  // Fail closed when no public peer header is present or any present public peer header is non-CF.
  const isVerifiedCfPeer =
    (realIp !== null || xffIp !== null) &&
    (realIp === null || realIsCf) &&
    (xffIp === null || xffIsCf);

  if (isVerifiedCfPeer) {
    return { ip: isPublicIp(headers.get("cf-connecting-ip")), isCfPeer: true };
  }

  // Never let a forged CF-range header mask a non-CF peer IP in the sibling header.
  const nonCfIp =
    realIsCf && !xffIsCf ? xffIp : xffIsCf && !realIsCf ? realIp : (realIp ?? xffIp);
  return { ip: nonCfIp, isCfPeer: false };
}

/**
 * Extract the client's public IP from request headers:
 * 1. `cf-connecting-ip` ONLY when `trustCloudflareHeaders` is true (default), at least one
 *    public peer header is present, and every present public peer header belongs to Cloudflare CIDRs.
 * 2. Otherwise the non-CF `x-real-ip` / rightmost public `x-forwarded-for`.
 */
export function extractPublicClientIp(
  headers: Pick<Headers, "get">,
  options?: ClientIpTrustOptions,
): string | null {
  return extractClientIpWithTrust(headers, options).ip;
}

/** Parse a verified `cf-ipcountry` header into an uppercase ISO-2 code, ignoring `XX` and `T1`. */
export function parseCfCountryHeader(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const code = raw.trim().toUpperCase();
  if (!ISO2_RE.test(code)) return null;
  if (IGNORED_CF_COUNTRY_CODES.has(code)) return null;
  return code;
}

/**
 * Bucket key for a client IP: an IPv4 literal as-is, an IPv6 literal as its /64 prefix
 * (`"2001:db8:1:2::/64"`, one subscriber normally holds a whole /64). Pass the output of `normalizeIp`, which
 * already unwraps IPv4-mapped IPv6. Returns null for anything else, including zone ids (`fe80::1%eth0`).
 */
export function ipv6Prefix64(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family !== 6) return null;
  const lower = ip.toLowerCase();
  const hextets = expandIpv6Hextets(lower) ?? expandDottedTailIpv6Hextets(lower)?.hextets ?? null;
  if (!hextets) return null;
  return `${hextets
    .slice(0, 4)
    .map((h) => h.toString(16))
    .join(":")}::/64`;
}

// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/geo-perimeter/visitor-geo`
 * Purpose: Visitor country resolution from verified edge headers, with an optional injected GeoIP cross-check.
 * Scope: Node.js server-only.
 * Invariants:
 *   - CF_HEADER_DEFAULT: without `lookupCountry`, a verified trusted peer resolves from `cf-ipcountry` (`source: "cf_header"`), loading no GeoIP data.
 *   - TRUST_GATE: `cf-ipcountry` from a non-trusted peer is ignored; a public non-trusted caller without a lookup is `lookup_unavailable`.
 *   - NO_CF_EDGE_FALLBACK: a verified peer with missing/non-public `cf-connecting-ip` uses verified `cf-ipcountry` or returns `lookup_unavailable`, never `internal`.
 *   - NO_RAW_IP_LOGS: `VisitorGeoResolution` never exposes raw IP addresses.
 * Side-effects: only those of the injected `lookupCountry`.
 * @public
 */

import { createTrustedProxyMatcher, extractClientIpWithTrust, parseCfCountryHeader } from "./cloudflare";
import { type GeoCountryLookupFn, type GeoIpSelfTestResult, runGeoIpSelfTest } from "./geoip";
import { classifyCountryCode } from "./policy";
import type { GeoCountryTier, GeoPolicyConfig, VisitorGeoResolution } from "./types";

const ISO2_RE = /^[A-Z]{2}$/;

export interface VisitorGeoResolverOptions {
  readonly policy?: GeoPolicyConfig | undefined;
  readonly trustCloudflareHeaders?: boolean | undefined;
  /** Replaces the default Cloudflare CIDRs; defaults to `policy.trustedProxyCidrs`. */
  readonly trustedProxyCidrs?: readonly string[] | undefined;
  /** Optional offline cross-check, e.g. `createGeoIpCountryLookup()`. Omit to resolve from `cf-ipcountry` only. */
  readonly lookupCountry?: GeoCountryLookupFn | undefined;
}

export interface VisitorGeoResolver {
  resolve(
    headers: Pick<Headers, "get">,
    override?: { readonly trustCloudflareHeaders?: boolean | undefined },
  ): VisitorGeoResolution;
  /** Self-test of the configured lookup; null when no lookup is configured. */
  runSelfTest(): GeoIpSelfTestResult | null;
}

function resolution(
  country: string | null,
  countryTier: GeoCountryTier,
  source: VisitorGeoResolution["source"],
  geoipCountry: string | null,
  cfCountry: string | null,
  mismatch = false,
): VisitorGeoResolution {
  return { country, countryTier, source, mismatch, geoipCountry, cfCountry };
}

/**
 * Create a reusable visitor geo resolver configured with a node's policy, trusted proxy CIDRs, and optional lookup.
 * Throws `TypeError` at construction when `trustedProxyCidrs` holds a malformed CIDR.
 */
export function createVisitorGeoResolver(
  options: VisitorGeoResolverOptions = {},
): VisitorGeoResolver {
  const policy = options.policy;
  const defaultTrust =
    options.trustCloudflareHeaders ?? policy?.trustCloudflareHeaders ?? true;
  const trustedProxyCidrs = options.trustedProxyCidrs ?? policy?.trustedProxyCidrs;
  if (trustedProxyCidrs) createTrustedProxyMatcher(trustedProxyCidrs);
  const lookupCountry = options.lookupCountry;
  const tierOf = (country: string) => classifyCountryCode(country, policy);

  return {
    runSelfTest(): GeoIpSelfTestResult | null {
      return lookupCountry ? runGeoIpSelfTest(lookupCountry) : null;
    },

    resolve(headers, override): VisitorGeoResolution {
      const trustCloudflareHeaders = override?.trustCloudflareHeaders ?? defaultTrust;
      const { ip, isCfPeer } = extractClientIpWithTrust(headers, {
        trustCloudflareHeaders,
        trustedProxyCidrs,
      });
      const cfCountry = isCfPeer ? parseCfCountryHeader(headers.get("cf-ipcountry")) : null;

      if (!ip && !isCfPeer) {
        return resolution(null, "internal", "none", null, null);
      }

      let geoipCountry: string | null = null;
      let lookupFailed = false;
      if (ip && lookupCountry) {
        try {
          const upper = lookupCountry(ip)?.trim().toUpperCase() ?? "";
          geoipCountry = ISO2_RE.test(upper) ? upper : null;
        } catch {
          lookupFailed = true;
        }
      }

      if (geoipCountry && cfCountry && geoipCountry !== cfCountry) {
        // Blocked header countries fail closed; otherwise self-hosted GeoIP beats stale edge tags.
        const winner = tierOf(cfCountry) === "blocked" ? cfCountry : geoipCountry;
        return resolution(winner, tierOf(winner), "geoip_cf_conflict", geoipCountry, cfCountry, true);
      }
      if (geoipCountry) {
        return resolution(geoipCountry, tierOf(geoipCountry), "geoip", geoipCountry, cfCountry);
      }
      if (cfCountry) {
        return resolution(cfCountry, tierOf(cfCountry), "cf_header", null, cfCountry);
      }
      return resolution(null, "lookup_unavailable", lookupFailed ? "error" : "none", null, null);
    },
  };
}

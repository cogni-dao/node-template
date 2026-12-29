// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/geo-perimeter/visitor-geo`
 * Purpose: Composable visitor geo resolver pairing verified Cloudflare CIDR trust with lazy `geoip-country` lookup.
 * Scope: Node.js server-only.
 * Invariants:
 *   - NO_CF_EDGE_FALLBACK: verified CF peer with missing/non-public `cf-connecting-ip` uses verified `cf-ipcountry` or returns `lookup_unavailable`, never `internal`.
 *   - NO_RAW_IP_LOGS: `VisitorGeoResolution` never exposes raw IP addresses.
 *   - TRUST_GATE: `trustCloudflareHeaders` defaults to `true` and fails closed when peer headers do not match Cloudflare CIDRs.
 * Side-effects: lazy binary DB load on first non-internal lookup when using `defaultGeoCountryLookup`.
 * @public
 */

import { extractClientIpWithTrust, parseCfCountryHeader } from "./cloudflare";
import {
  defaultGeoCountryLookup,
  type GeoCountryLookupFn,
  type GeoIpSelfTestResult,
  runGeoIpSelfTest,
} from "./geoip";
import { classifyCountryCode } from "./policy";
import type { GeoCountryClass, GeoPolicyConfig } from "./types";

const ISO2_RE = /^[A-Z]{2}$/;

export interface VisitorGeoResolution {
  readonly country: string | null;
  readonly countryClass: GeoCountryClass;
  readonly source: "geoip" | "cf_header" | "geoip_cf_conflict" | "none" | "error";
  readonly mismatch: boolean;
  readonly geoipCountry: string | null;
  readonly cfCountry: string | null;
}

export interface VisitorGeoResolverOptions {
  readonly policy?: GeoPolicyConfig | undefined;
  readonly trustCloudflareHeaders?: boolean | undefined;
  readonly lookupCountry?: GeoCountryLookupFn | undefined;
}

export interface VisitorGeoResolver {
  resolve(
    headers: Pick<Headers, "get">,
    override?: { readonly trustCloudflareHeaders?: boolean | undefined },
  ): VisitorGeoResolution;
  runSelfTest(): GeoIpSelfTestResult;
}

/**
 * Create a reusable visitor geo resolver configured with a node's policy and optional injected lookup function.
 */
export function createVisitorGeoResolver(
  options: VisitorGeoResolverOptions = {},
): VisitorGeoResolver {
  const defaultTrust =
    options.trustCloudflareHeaders ?? options.policy?.trustCloudflareHeaders ?? true;
  const lookupCountry = options.lookupCountry ?? defaultGeoCountryLookup;
  const policy = options.policy;

  return {
    runSelfTest(): GeoIpSelfTestResult {
      return runGeoIpSelfTest(lookupCountry);
    },

    resolve(
      headers: Pick<Headers, "get">,
      override?: { readonly trustCloudflareHeaders?: boolean | undefined },
    ): VisitorGeoResolution {
      const trustCloudflareHeaders = override?.trustCloudflareHeaders ?? defaultTrust;
      const { ip, isCfPeer } = extractClientIpWithTrust(headers, { trustCloudflareHeaders });
      const cfCountry = isCfPeer ? parseCfCountryHeader(headers.get("cf-ipcountry")) : null;

      if (!ip) {
        if (isCfPeer) {
          if (cfCountry) {
            return {
              country: cfCountry,
              countryClass: classifyCountryCode(cfCountry, policy),
              source: "cf_header",
              mismatch: false,
              geoipCountry: null,
              cfCountry,
            };
          }
          return {
            country: null,
            countryClass: "lookup_unavailable",
            source: "none",
            mismatch: false,
            geoipCountry: null,
            cfCountry: null,
          };
        }
        return {
          country: null,
          countryClass: "internal",
          source: "none",
          mismatch: false,
          geoipCountry: null,
          cfCountry: null,
        };
      }

      let geoipCountry: string | null = null;
      let lookupFailed = false;
      try {
        const raw = lookupCountry(ip);
        const upper = raw?.trim().toUpperCase() ?? "";
        geoipCountry = ISO2_RE.test(upper) ? upper : null;
      } catch {
        lookupFailed = true;
      }

      if (geoipCountry && cfCountry && geoipCountry !== cfCountry) {
        // Full-block countries fail closed; otherwise self-hosted geoip beats stale CF tags.
        const winner =
          classifyCountryCode(cfCountry, policy) === "restricted_full"
            ? cfCountry
            : geoipCountry;
        return {
          country: winner,
          countryClass: classifyCountryCode(winner, policy),
          source: "geoip_cf_conflict",
          mismatch: true,
          geoipCountry,
          cfCountry,
        };
      }

      if (geoipCountry) {
        return {
          country: geoipCountry,
          countryClass: classifyCountryCode(geoipCountry, policy),
          source: "geoip",
          mismatch: false,
          geoipCountry,
          cfCountry,
        };
      }

      if (cfCountry) {
        return {
          country: cfCountry,
          countryClass: classifyCountryCode(cfCountry, policy),
          source: "cf_header",
          mismatch: false,
          geoipCountry: null,
          cfCountry,
        };
      }

      return {
        country: null,
        countryClass: "lookup_unavailable",
        source: lookupFailed ? "error" : "none",
        mismatch: false,
        geoipCountry: null,
        cfCountry: null,
      };
    },
  };
}

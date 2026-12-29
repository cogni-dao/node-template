// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/geo-perimeter/server`
 * Purpose: Node.js server-only surface for Cloudflare CIDR verification, lazy `geoip-country` lookup, visitor geo resolution, and Next.js proxy helper composition.
 * Scope: Server-only (imports `node:net` and `node:module`). Never import from client components.
 * Side-effects: lazy binary DB load on first non-internal lookup.
 * @public
 */

export {
  CLOUDFLARE_CIDRS_VERIFIED_AT,
  CLOUDFLARE_IPV4_CIDRS,
  CLOUDFLARE_IPV6_CIDRS,
  extractClientIpWithTrust,
  extractPublicClientIp,
  isCloudflarePeerIp,
  isPublicIp,
  normalizeIp,
  parseCfCountryHeader,
} from "./cloudflare";
export {
  _resetGeoIpSelfTestCacheForTest,
  defaultGeoCountryLookup,
  runGeoIpSelfTest,
  type GeoCountryLookupFn,
  type GeoIpSelfTestResult,
} from "./geoip";
export {
  createNextGeoProxyHelper,
  type GeoProxyOutcome,
  type GeoProxyRequest,
  type NextGeoProxyHelper,
  type NextGeoProxyHelperOptions,
} from "./proxy-helper";
export {
  createVisitorGeoResolver,
  type VisitorGeoResolution,
  type VisitorGeoResolver,
  type VisitorGeoResolverOptions,
} from "./visitor-geo";
export * from "./index";

// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/geo-perimeter/server`
 * Purpose: Node.js server-only surface for trusted-proxy CIDR verification, IP normalization, opt-in `geoip-country` lookup, visitor geo resolution, and Next.js proxy helper composition.
 * Scope: Server-only (imports `node:net` and `node:module`). Never import from client components.
 * Side-effects: none at import; GeoIP data loads only through `createGeoIpCountryLookup()`.
 * @public
 */

export {
  CLOUDFLARE_CIDRS_VERIFIED_AT,
  CLOUDFLARE_IPV4_CIDRS,
  CLOUDFLARE_IPV6_CIDRS,
  type ClientIpTrustOptions,
  createTrustedProxyMatcher,
  extractClientIpWithTrust,
  extractPublicClientIp,
  ipv6Prefix64,
  isCloudflarePeerIp,
  isPublicIp,
  normalizeIp,
  parseCfCountryHeader,
  type TrustedProxyMatcher,
} from "./cloudflare";
export {
  createGeoIpCountryLookup,
  type GeoCountryLookupFn,
  GeoIpModuleUnavailableError,
  type GeoIpSelfTestResult,
  runGeoIpSelfTest,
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
  type VisitorGeoResolver,
  type VisitorGeoResolverOptions,
} from "./visitor-geo";
export * from "./index";

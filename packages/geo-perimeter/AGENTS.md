# geo-perimeter

Published `@cogni-dao/geo-perimeter` owns the node-agnostic geo-perimeter mechanism for Cogni nodes: `APP_ALIAS_HOSTS`-driven single- or multi-alias host pairing, hostname sanitization, configurable geo header helpers, a domain-neutral policy matrix with a node-local override hook, trusted-proxy CIDR verification (Cloudflare by default), Cloudflare country headers by default, an opt-in offline `geoip-country` lookup, and a framework-free helper composable inside Next.js `app/src/proxy.ts`. Design: https://node-template.cognidao.org/knowledge/geo-perimeter-package-design

Entrypoints:
- `.` (pure, client/server safe; zero `node:*`, filesystem, or `geoip-country` imports): host pairing (`parseAppAliasHosts`, `createAliasHostPairs`, `sanitizeHostname`, `resolveRequestHostname`), headers (`stripGeoHeaders`, `buildSanitizedGeoHeaders`, `createGeoHeaderNames`, `normalizeHeaderPrefix`, `DEFAULT_GEO_HEADER_PREFIX`), policy (`classifyCountryCode`, `classifyDefaultGeoRoute`, `evaluateGeoAccess`), enums (`GEO_COUNTRY_TIERS`, `GEO_ROUTE_KINDS`, `GEO_ALIGNMENTS`, `GEO_ACTIONS`, `GEO_PERIMETER_EVENTS`), and types (`SiteRole`, `GeoCountryTier`, `GeoRouteKind`, `GeoRedirectRule`, `GeoPolicyConfig`, `GeoCustomPolicyEvaluator`, ...).
- `./server` (Node.js server-only): `CLOUDFLARE_*` CIDR defaults, `createTrustedProxyMatcher`, `normalizeIp`, `ipv6Prefix64`, `isCloudflarePeerIp`, `isPublicIp`, `extractClientIpWithTrust`, `extractPublicClientIp`, `parseCfCountryHeader`, `createGeoIpCountryLookup`, `GeoIpModuleUnavailableError`, `runGeoIpSelfTest`, `createVisitorGeoResolver`, `createNextGeoProxyHelper`.

Rules (a published contract; changing any is a version bump):
- Keep this package strictly node-agnostic: no node names, region names, product terms, or node-specific country lists in source, tests, or docs. Product exemptions belong in a node's own `evaluateCustomPolicy`.
- `geoip-country` stays an optional peer: no module-scope import or `createRequire`; it loads only through `createGeoIpCountryLookup()` on the first lookup, with zero `fsWatcher` calls.
- Fail closed on missing/non-trusted peer headers, never fall back to edge IPs, never trust `cf-ipcountry` from a non-trusted peer, and never emit raw IP addresses in events or resolution outputs.
- Never echo untrusted `X-Forwarded-Host` into redirect targets; redirect only to the primary or alias-role hosts from `createAliasHostPairs`, including custom-evaluator redirects.
- Preserve `451` over `307` for misaligned writes, `infra` bypass ahead of lookups and custom rules, and 451 on writes from `restricted` and `lookup_unavailable` visitors.

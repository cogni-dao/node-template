# geo-perimeter

Published `@cogni-dao/geo-perimeter` owns the node-agnostic geo-perimeter mechanism for Cogni nodes: `APP_ALIAS_HOSTS`-driven host pairing, hostname sanitization, configurable geo header helpers, policy evaluation, official Cloudflare IPv4/IPv6 CIDR verification, lazy OSS `geoip-country` lookup, and a framework-free helper composable inside Next.js `app/src/proxy.ts`.

Entrypoints:
- `.` (pure, client/server safe; zero `node:*`, filesystem, or `geoip-country` imports): `parseAppAliasHosts`, `createAliasHostPairs`, `sanitizeHostname`, `resolveRequestHostname`, `stripGeoHeaders`, `buildSanitizedGeoHeaders`, `createGeoHeaderNames`, `normalizeHeaderPrefix`, `DEFAULT_GEO_HEADER_PREFIX`, `classifyCountryCode`, `classifyDefaultGeoRoute`, `evaluateGeoAccess`, `GEO_PERIMETER_EVENTS`, and TypeScript policy interfaces.
- `./server` (Node.js server-only): `CLOUDFLARE_CIDRS_VERIFIED_AT`, `CLOUDFLARE_IPV4_CIDRS`, `CLOUDFLARE_IPV6_CIDRS`, `normalizeIp`, `isCloudflarePeerIp`, `isPublicIp`, `extractPublicClientIp`, `parseCfCountryHeader`, `defaultGeoCountryLookup`, `runGeoIpSelfTest`, `createVisitorGeoResolver`, and `createNextGeoProxyHelper`.

Rules (a published contract; changing any is a version bump):
- Keep this package strictly node-agnostic: no node names and no node-specific country lists inside source or tests.
- Keep `geoip-country` lazily loaded via `createRequire` with zero `fsWatcher` calls.
- Fail closed on missing/non-CF peer headers, never fall back to Cloudflare edge IPs, and never emit raw IP addresses in events or resolution outputs.
- Never echo untrusted `X-Forwarded-Host` into redirect targets; redirect only to paired hosts from `createAliasHostPairs`.
- Preserve `451` over `307` on `open_write`, unwind-safe `exit_write`, and `infra` bypass.

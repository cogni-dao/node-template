// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/geo-perimeter/proxy-helper`
 * Purpose: Lightweight framework-free helper composable inside Next.js 16 `app/src/proxy.ts`.
 * Scope: Node.js server-only. Zero `next/server`, DB, or container imports.
 * Invariants:
 *   - SAFE_REDIRECT_PATH: `redirect_307` sanitizes `pathname` against `//` and `/\` open redirects and pins `origin`.
 *   - INFRA_NO_LOOKUP: `infra` routes skip visitor lookup, self-test, and `evaluateCustomPolicy`, while still stripping inbound geo headers.
 *   - CLOSED_REDIRECT_HOSTS: a 307 (default or custom) is honoured only for GET/HEAD to the primary or an alias-role host.
 *   - GUARDED_EVENTS: `onEvent` failures never break request evaluation; events never carry raw IPs.
 * Side-effects: only those of an injected `lookupCountry`.
 * @public
 */

import type { GeoCountryLookupFn } from "./geoip";
import { buildSanitizedGeoHeaders, createGeoHeaderNames, stripGeoHeaders } from "./headers";
import { createAliasHostPairs, resolveRequestHostname } from "./hosts";
import { classifyDefaultGeoRoute, evaluateGeoAccess } from "./policy";
import {
  type AliasHostPairs,
  GEO_PERIMETER_EVENTS,
  type GeoAccessHeaders,
  type GeoCustomPolicyEvaluator,
  type GeoDecision,
  type GeoPerimeterEvent,
  type GeoPolicyConfig,
  type GeoRouteClassifierInput,
  type GeoRouteKind,
  type VisitorGeoResolution,
} from "./types";
import { createVisitorGeoResolver } from "./visitor-geo";

export interface GeoProxyRequest {
  readonly method: string;
  readonly pathname: string;
  readonly search?: string | undefined;
  readonly host?: string | null | undefined;
  readonly headers: Headers;
  readonly hasAgentBearerSyntax?: boolean | undefined;
}

export type GeoProxyOutcome =
  | {
      readonly action: "block_451";
      readonly status: 451;
      readonly body: {
        readonly error: "region_restricted";
        readonly country: string | null;
        readonly tier: GeoDecision["countryTier"];
        readonly siteJurisdiction: string;
      };
      readonly responseHeaders: Readonly<Record<string, string>>;
      readonly decision: GeoDecision;
      readonly visitor: VisitorGeoResolution;
    }
  | {
      readonly action: "redirect_307";
      readonly status: 307;
      readonly location: string;
      readonly responseHeaders: Readonly<Record<string, string>>;
      readonly decision: GeoDecision;
      readonly visitor: VisitorGeoResolution;
    }
  | {
      readonly action: "pass";
      readonly status: 200;
      readonly requestHeaders: Headers;
      readonly responseHeaders: Readonly<Record<string, string>>;
      readonly decision: GeoDecision;
      readonly visitor: VisitorGeoResolution;
    };

export interface NextGeoProxyHelperOptions {
  readonly policy: GeoPolicyConfig;
  readonly baseUrl?: string | undefined;
  readonly aliasHosts?: readonly string[] | string | undefined;
  readonly redirectEnabled?: boolean | undefined;
  readonly trustCloudflareHeaders?: boolean | undefined;
  /** Replaces the default Cloudflare CIDRs; defaults to `policy.trustedProxyCidrs`. */
  readonly trustedProxyCidrs?: readonly string[] | undefined;
  /** Optional offline cross-check, e.g. `createGeoIpCountryLookup()`. */
  readonly lookupCountry?: GeoCountryLookupFn | undefined;
  readonly classifyRoute?: ((input: GeoRouteClassifierInput) => GeoRouteKind) | undefined;
  /** Defaults to `policy.evaluateCustomPolicy`. */
  readonly evaluateCustomPolicy?: GeoCustomPolicyEvaluator | undefined;
  readonly onEvent?: ((event: GeoPerimeterEvent) => void) | undefined;
}

export interface NextGeoProxyHelper {
  readonly aliasHostPairs: AliasHostPairs;
  readonly headerNames: GeoAccessHeaders;
  evaluate(req: GeoProxyRequest): GeoProxyOutcome;
}

const INFRA_VISITOR_GEO: VisitorGeoResolution = {
  country: null,
  countryTier: "internal",
  source: "none",
  mismatch: false,
  geoipCountry: null,
  cfCountry: null,
};

function hasOwn(record: Readonly<Record<string, string>>, key: string): boolean {
  // biome-ignore lint/suspicious/noPrototypeBuiltins: ES2020 lib has no Object.hasOwn
  return Object.prototype.hasOwnProperty.call(record, key);
}

function sanitizeRedirectLocation(redirectHost: string, rawPath: string, search: string): string {
  const safePath =
    rawPath.startsWith("/") && !rawPath.startsWith("//") && !rawPath.startsWith("/\\")
      ? rawPath
      : "/";
  const expectedOrigin = `https://${redirectHost}`;
  const targetUrl = new URL(`${safePath}${search}`, expectedOrigin);
  if (targetUrl.origin !== expectedOrigin) {
    return expectedOrigin;
  }
  if (targetUrl.pathname.startsWith("//")) {
    targetUrl.pathname = targetUrl.pathname.replace(/^\/+/, "/");
  }
  return targetUrl.toString();
}

function emitSafe(
  onEvent: ((event: GeoPerimeterEvent) => void) | undefined,
  ev: GeoPerimeterEvent,
): void {
  if (!onEvent) return;
  try {
    onEvent(ev);
  } catch {
    // Observability failures must never break request perimeter decisions.
  }
}

/**
 * Create a lightweight geo-perimeter helper composable inside Next.js 16 `app/src/proxy.ts`.
 * Contains zero Next.js, database, or container imports. Throws at construction on malformed `trustedProxyCidrs`.
 */
export function createNextGeoProxyHelper(options: NextGeoProxyHelperOptions): NextGeoProxyHelper {
  const { policy } = options;
  const aliasHostPairs = createAliasHostPairs({
    baseUrl: options.baseUrl,
    aliasHosts: options.aliasHosts,
    aliasLabel: policy.aliasLabel,
    redirectRules: policy.redirectRules,
  });

  const allowedHosts = new Set<string>();
  if (aliasHostPairs.primaryHost) allowedHosts.add(aliasHostPairs.primaryHost);
  for (const host of aliasHostPairs.aliasHosts) allowedHosts.add(host);

  const isClosedRedirectHost = (host: string | null): host is string =>
    host !== null &&
    (host === aliasHostPairs.primaryHost || hasOwn(aliasHostPairs.aliasToPrimary, host));

  const headerNames = createGeoHeaderNames(policy.headerPrefix, policy.headerOverrides);
  const allHeaderNames = [
    headerNames.siteJurisdiction,
    headerNames.effectiveJurisdiction,
    headerNames.visitorCountry,
    headerNames.countryTier,
    headerNames.alignment,
  ];
  const classifyRoute = options.classifyRoute ?? policy.classifyRoute ?? classifyDefaultGeoRoute;
  const evaluateCustomPolicy = options.evaluateCustomPolicy ?? policy.evaluateCustomPolicy;
  const redirectEnabled = options.redirectEnabled ?? policy.redirectEnabled ?? false;
  const visitorResolver = createVisitorGeoResolver({
    policy,
    trustCloudflareHeaders: options.trustCloudflareHeaders,
    trustedProxyCidrs: options.trustedProxyCidrs,
    lookupCountry: options.lookupCountry,
  });

  let selfTestDone = false;

  return {
    aliasHostPairs,
    headerNames,

    evaluate(req: GeoProxyRequest): GeoProxyOutcome {
      const method = req.method.toUpperCase();
      const isSafeRedirectMethod = method === "GET" || method === "HEAD";
      const siteHost = resolveRequestHostname(
        req.headers.get("host") ?? req.host ?? null,
        req.headers.get("x-forwarded-host"),
        { allowedHosts },
      );
      const hasAgentBearerSyntax = req.hasAgentBearerSyntax ?? false;
      const routeKind = classifyRoute({ pathname: req.pathname, method, hasAgentBearerSyntax });
      const isInfra = routeKind === "infra";

      if (!isInfra && !selfTestDone) {
        selfTestDone = true;
        const selfTest = visitorResolver.runSelfTest();
        if (selfTest !== null) {
          emitSafe(options.onEvent, {
            event: GEO_PERIMETER_EVENTS.GEO_SELF_TEST,
            ok: selfTest.ok,
            sampleCountry: selfTest.sampleCountry,
            ...(selfTest.error !== undefined ? { error: selfTest.error } : {}),
          });
        }
      }

      const visitor = isInfra ? INFRA_VISITOR_GEO : visitorResolver.resolve(req.headers);
      const defaultDecision = evaluateGeoAccess({
        siteHost,
        aliasHostPairs,
        country: visitor.country,
        countryTier: visitor.countryTier,
        policy,
        routeKind,
        method,
        redirectEnabled: redirectEnabled && isSafeRedirectMethod,
      });

      let decision = defaultDecision;
      if (!isInfra && evaluateCustomPolicy) {
        const custom = evaluateCustomPolicy({
          method,
          pathname: req.pathname,
          search: req.search ?? "",
          host: siteHost,
          headers: req.headers,
          visitor,
          hostPairs: aliasHostPairs,
          hasAgentBearerSyntax,
          routeKind,
          defaultDecision,
        });
        if (custom) {
          // A custom redirect outside the closed host set, or on an unsafe method, keeps the default decision.
          const invalidRedirect =
            custom.status === 307 &&
            (!isSafeRedirectMethod ||
              !isClosedRedirectHost(custom.redirectHost) ||
              custom.redirectHost === siteHost);
          decision = invalidRedirect ? defaultDecision : custom;
        }
      }

      if (
        decision.alignment === "misaligned_blocked" ||
        decision.alignment === "misaligned_served" ||
        visitor.mismatch
      ) {
        emitSafe(options.onEvent, {
          event: GEO_PERIMETER_EVENTS.GEO_ACCESS,
          route: req.pathname,
          method,
          routeKind: decision.routeKind,
          siteJurisdiction: decision.siteJurisdiction,
          effectiveJurisdiction: decision.effectiveJurisdiction,
          country: visitor.country,
          countryTier: decision.countryTier,
          alignment: decision.alignment,
          action: decision.action,
          status: decision.status,
          mismatch: visitor.mismatch,
          ...(visitor.mismatch
            ? { geoipCountry: visitor.geoipCountry, cfCountry: visitor.cfCountry }
            : {}),
        });
      }

      if (decision.status === 451) {
        return {
          action: "block_451",
          status: 451,
          body: {
            error: "region_restricted",
            country: visitor.country,
            tier: decision.countryTier,
            siteJurisdiction: decision.siteJurisdiction,
          },
          responseHeaders: {
            "cache-control": "no-store",
            [headerNames.siteJurisdiction]: decision.siteJurisdiction,
          },
          decision,
          visitor,
        };
      }

      if (
        decision.status === 307 &&
        isSafeRedirectMethod &&
        isClosedRedirectHost(decision.redirectHost)
      ) {
        return {
          action: "redirect_307",
          status: 307,
          location: sanitizeRedirectLocation(decision.redirectHost, req.pathname, req.search ?? ""),
          responseHeaders: {
            "cache-control": "no-store",
            [headerNames.siteJurisdiction]: decision.siteJurisdiction,
          },
          decision,
          visitor,
        };
      }

      const requestHeaders = isInfra
        ? stripGeoHeaders(req.headers, policy.headerPrefix, allHeaderNames)
        : buildSanitizedGeoHeaders(req.headers, decision, visitor.country, {
            headerPrefix: policy.headerPrefix,
            headerOverrides: policy.headerOverrides,
          });

      return {
        action: "pass",
        status: 200,
        requestHeaders,
        responseHeaders: {
          [headerNames.siteJurisdiction]: decision.siteJurisdiction,
        },
        decision,
        visitor,
      };
    },
  };
}

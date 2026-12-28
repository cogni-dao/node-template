// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/geo-perimeter/proxy-helper`
 * Purpose: Lightweight framework-free helper composable inside Next.js 16 `app/src/proxy.ts`.
 * Scope: Node.js server-only. Zero `next/server`, DB, or container imports.
 * Invariants:
 *   - SAFE_REDIRECT_PATH: `redirect_307` sanitizes `pathname` against `//` and `/\` open redirects and pins `origin`.
 *   - INFRA_NO_LOOKUP: `infra` routes skip visitor geo lookup and self-test while still stripping inbound spoofed geo headers.
 *   - GUARDED_EVENTS: `onEvent` failures never break request evaluation; events never carry raw IPs.
 * Side-effects: lazy DB load on first non-infra request (via `createVisitorGeoResolver`).
 * @public
 */

import type { GeoCountryLookupFn } from "./geoip";
import { buildSanitizedGeoHeaders, createGeoHeaderNames, stripGeoHeaders } from "./headers";
import { createAliasHostPairs, resolveRequestHostname } from "./hosts";
import { classifyDefaultGeoRoute, evaluateGeoAccess } from "./policy";
import { createVisitorGeoResolver, type VisitorGeoResolution } from "./visitor-geo";
import {
  type AliasHostPairs,
  GEO_PERIMETER_EVENTS,
  type GeoAccessHeaders,
  type GeoDecision,
  type GeoPerimeterEvent,
  type GeoPolicyConfig,
  type GeoRouteClass,
  type GeoRouteClassifierInput,
} from "./types";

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
        readonly tier: GeoDecision["countryClass"];
        readonly siteJurisdiction: GeoDecision["siteJurisdiction"];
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
  readonly lookupCountry?: GeoCountryLookupFn | undefined;
  readonly classifyRoute?: ((input: GeoRouteClassifierInput) => GeoRouteClass) | undefined;
  readonly onEvent?: ((event: GeoPerimeterEvent) => void) | undefined;
}

export interface NextGeoProxyHelper {
  readonly aliasHostPairs: AliasHostPairs;
  readonly headerNames: GeoAccessHeaders;
  evaluate(req: GeoProxyRequest): GeoProxyOutcome;
}

const INFRA_VISITOR_GEO: VisitorGeoResolution = {
  country: null,
  countryClass: "internal",
  source: "none",
  mismatch: false,
  geoipCountry: null,
  cfCountry: null,
};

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

function emitSafe(onEvent: ((event: GeoPerimeterEvent) => void) | undefined, ev: GeoPerimeterEvent): void {
  if (!onEvent) return;
  try {
    onEvent(ev);
  } catch {
    // Observability failures must never break request perimeter decisions.
  }
}

/**
 * Create a lightweight geo-perimeter helper composable inside Next.js 16 `app/src/proxy.ts`.
 * Contains zero Next.js, database, or container imports.
 */
export function createNextGeoProxyHelper(
  options: NextGeoProxyHelperOptions,
): NextGeoProxyHelper {
  const { policy } = options;
  const aliasHostPairs = createAliasHostPairs({
    baseUrl: options.baseUrl,
    aliasHosts: options.aliasHosts,
    aliasLabel: policy.aliasLabel,
  });

  const allowedHosts = new Set<string>();
  if (aliasHostPairs.primaryHost) allowedHosts.add(aliasHostPairs.primaryHost);
  for (const host of aliasHostPairs.aliasHosts) allowedHosts.add(host);

  const headerNames = createGeoHeaderNames(policy.headerPrefix, policy.headerOverrides);
  const classifyRoute = options.classifyRoute ?? policy.classifyRoute ?? classifyDefaultGeoRoute;
  const redirectEnabled = options.redirectEnabled ?? policy.redirectEnabled ?? false;
  const visitorResolver = createVisitorGeoResolver({
    policy,
    trustCloudflareHeaders: options.trustCloudflareHeaders,
    lookupCountry: options.lookupCountry,
  });

  let selfTestEmitted = false;

  return {
    aliasHostPairs,
    headerNames,

    evaluate(req: GeoProxyRequest): GeoProxyOutcome {
      const method = req.method.toUpperCase();
      const siteHost = resolveRequestHostname(
        req.headers.get("host") ?? req.host ?? null,
        req.headers.get("x-forwarded-host"),
        allowedHosts.size > 0 ? { allowedHosts } : undefined,
      );
      const routeClass = classifyRoute({
        pathname: req.pathname,
        method,
        hasAgentBearerSyntax: req.hasAgentBearerSyntax ?? false,
      });

      const isInfra = routeClass === "infra";
      if (!isInfra && !selfTestEmitted) {
        selfTestEmitted = true;
        const selfTest = visitorResolver.runSelfTest();
        emitSafe(options.onEvent, {
          event: GEO_PERIMETER_EVENTS.GEO_SELF_TEST,
          ok: selfTest.ok,
          sampleCountry: selfTest.sampleCountry,
          ...(selfTest.error !== undefined ? { error: selfTest.error } : {}),
        });
      }

      const visitor = isInfra ? INFRA_VISITOR_GEO : visitorResolver.resolve(req.headers);
      const isSafeRedirectMethod = method === "GET" || method === "HEAD";
      const decision = evaluateGeoAccess({
        siteHost,
        aliasHostPairs,
        countryClass: visitor.countryClass,
        policy,
        routeClass,
        redirectEnabled: redirectEnabled && isSafeRedirectMethod,
      });

      if (
        decision.alignment === "misaligned_blocked" ||
        decision.alignment === "misaligned_served" ||
        visitor.mismatch
      ) {
        emitSafe(options.onEvent, {
          event: GEO_PERIMETER_EVENTS.GEO_ACCESS,
          route: req.pathname,
          method,
          siteJurisdiction: decision.siteJurisdiction,
          effectiveJurisdiction: decision.effectiveJurisdiction,
          country: visitor.country,
          countryClass: decision.countryClass,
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
            tier: decision.countryClass,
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

      if (decision.status === 307 && decision.redirectHost && isSafeRedirectMethod) {
        return {
          action: "redirect_307",
          status: 307,
          location: sanitizeRedirectLocation(
            decision.redirectHost,
            req.pathname,
            req.search ?? "",
          ),
          responseHeaders: {
            "cache-control": "no-store",
            [headerNames.siteJurisdiction]: decision.siteJurisdiction,
          },
          decision,
          visitor,
        };
      }

      const requestHeaders = isInfra
        ? stripGeoHeaders(req.headers, policy.headerPrefix, [
            headerNames.siteJurisdiction,
            headerNames.effectiveJurisdiction,
            headerNames.visitorCountry,
            headerNames.countryClass,
            headerNames.alignment,
          ])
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

// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/geo-perimeter/policy`
 * Purpose: Pure country classification, default route classification, and geo-access decision matrix.
 * Scope: Client/server safe; zero Node.js, FS, or node-specific country lists.
 * Invariants:
 *   - 451_BEATS_307: `open_write` refuses restricted countries with HTTP 451 before any redirect check.
 *   - UNWIND_SAFE: `exit_write` blocks only `restricted_full`, allowing `restricted_close_only` and `alias_target` to unwind.
 *   - INFRA_BYPASS: `infra` routes always pass with `countMetric: false`.
 *   - CLOSED_REDIRECT_HOSTS: redirects read only own keys of `aliasHostPairs` maps.
 * Side-effects: none
 * @public
 */

import { sanitizeHostname } from "./hosts";
import type {
  AliasHostPairs,
  GeoCountryClass,
  GeoDecision,
  GeoPolicyConfig,
  GeoRouteClass,
  GeoRouteClassifierInput,
  SiteJurisdiction,
} from "./types";

const ISO2_RE = /^[A-Z]{2}$/;

const DEFAULT_INFRA_PATHS = new Set([
  "/livez",
  "/readyz",
  "/version",
  "/api/metrics",
  "/api/v1/deploy/qualification",
]);

const DEFAULT_PUBLIC_API_EXACT = new Set([
  "/api/v1/agent/register",
  "/api/v1/identity/bindings/import/start",
]);

function hasOwn(record: Readonly<Record<string, string>>, key: string): boolean {
  // biome-ignore lint/suspicious/noPrototypeBuiltins: ES2020 lib has no Object.hasOwn
  return Object.prototype.hasOwnProperty.call(record, key);
}

function toUpperCountrySet(
  codes: readonly string[] | ReadonlySet<string> | undefined,
): ReadonlySet<string> {
  if (!codes) return new Set();
  const out = new Set<string>();
  for (const raw of codes) {
    const code = raw.trim().toUpperCase();
    if (ISO2_RE.test(code)) out.add(code);
  }
  return out;
}

/**
 * Classify an ISO-3166-1 alpha-2 country code using node-supplied policy sets.
 * Precedence: `restricted_full` > `alias_target` > `restricted_close_only` > `frontend_only` > `allowed`.
 */
export function classifyCountryCode(
  country: string | null | undefined,
  policy?:
    | Pick<
        GeoPolicyConfig,
        | "fullBlockCountries"
        | "closeOnlyCountries"
        | "aliasTargetCountries"
        | "frontendOnlyCountries"
      >
    | undefined,
  availability: "internal" | "lookup_unavailable" = "internal",
): GeoCountryClass {
  if (!country) return availability;
  const code = country.trim().toUpperCase();
  if (!ISO2_RE.test(code)) return availability;

  const fullBlock = toUpperCountrySet(policy?.fullBlockCountries);
  if (fullBlock.has(code)) return "restricted_full";

  const aliasTarget = toUpperCountrySet(policy?.aliasTargetCountries);
  if (aliasTarget.has(code)) return "alias_target";

  const closeOnly = toUpperCountrySet(policy?.closeOnlyCountries);
  if (closeOnly.has(code)) return "restricted_close_only";

  const frontendOnly = toUpperCountrySet(policy?.frontendOnlyCountries);
  if (frontendOnly.has(code)) return "frontend_only";

  return "allowed";
}

/** Default node-agnostic route classifier (`infra` -> `public_api` -> `agent_api`/`session_api` -> `page_read`). */
export function classifyDefaultGeoRoute(input: GeoRouteClassifierInput): GeoRouteClass {
  const { pathname, hasAgentBearerSyntax } = input;
  if (DEFAULT_INFRA_PATHS.has(pathname)) {
    return "infra";
  }
  if (pathname.startsWith("/api/v1/public/") || DEFAULT_PUBLIC_API_EXACT.has(pathname)) {
    return "public_api";
  }
  if (pathname.startsWith("/api/v1/")) {
    return hasAgentBearerSyntax ? "agent_api" : "session_api";
  }
  return "page_read";
}

/**
 * Evaluate the geo-access decision for a single request.
 * Uses only closed host maps from `aliasHostPairs` for `307` redirect targets.
 */
export function evaluateGeoAccess(input: {
  readonly siteHost: string | null | undefined;
  readonly aliasHostPairs?: AliasHostPairs | undefined;
  readonly country?: string | null | undefined;
  readonly countryClass?: GeoCountryClass | undefined;
  readonly policy?: GeoPolicyConfig | undefined;
  readonly routeClass: GeoRouteClass;
  readonly redirectEnabled?: boolean | undefined;
}): GeoDecision {
  const { aliasHostPairs, policy, routeClass } = input;
  const cleanHost = sanitizeHostname(input.siteHost);

  const primaryJurisdiction: SiteJurisdiction = policy?.primaryJurisdiction ?? "primary";
  const aliasJurisdiction: SiteJurisdiction = policy?.aliasJurisdiction ?? "alias";

  const isAliasSite =
    cleanHost !== null &&
    aliasHostPairs !== undefined &&
    hasOwn(aliasHostPairs.aliasToPrimary, cleanHost);
  const siteRole: "primary" | "alias" = isAliasSite ? "alias" : "primary";
  const siteJurisdiction: SiteJurisdiction = isAliasSite ? aliasJurisdiction : primaryJurisdiction;

  const countryClass: GeoCountryClass =
    input.countryClass ?? classifyCountryCode(input.country, policy);

  const base = (overrides: Partial<GeoDecision>): GeoDecision => ({
    routeClass,
    siteRole,
    siteJurisdiction,
    effectiveJurisdiction: siteJurisdiction,
    countryClass,
    alignment: "aligned",
    action: "pass",
    status: 200,
    redirectHost: null,
    countMetric: true,
    ...overrides,
  });

  // Rule 1: infra always bypasses geo blocking and redirects.
  if (routeClass === "infra") {
    return base({ alignment: "internal_or_unknown", countMetric: false });
  }

  // Rule 2: open_write — 451 beats 307.
  if (routeClass === "open_write") {
    const aliasBlocksOpen = policy?.aliasTargetBlocksOpenWrite ?? true;
    if (
      countryClass === "restricted_full" ||
      countryClass === "restricted_close_only" ||
      countryClass === "lookup_unavailable" ||
      (countryClass === "alias_target" && aliasBlocksOpen)
    ) {
      return base({
        alignment: "misaligned_blocked",
        action: "block_451",
        status: 451,
      });
    }
    if (countryClass === "internal") {
      return base({ alignment: "internal_or_unknown" });
    }
    return base({ alignment: "aligned" });
  }

  // Rule 3: exit_write — unwind-safe (blocks only restricted_full).
  if (routeClass === "exit_write") {
    if (countryClass === "restricted_full") {
      return base({
        alignment: "misaligned_blocked",
        action: "block_451",
        status: 451,
      });
    }
    if (countryClass === "internal" || countryClass === "lookup_unavailable") {
      return base({ alignment: "internal_or_unknown" });
    }
    return base({ alignment: "aligned" });
  }

  // Rule 4: non-redirected API pass-throughs (guarded routes enforce policy in-route).
  if (
    routeClass === "guarded_write" ||
    routeClass === "agent_api" ||
    routeClass === "session_api"
  ) {
    const effectiveJurisdiction: SiteJurisdiction =
      countryClass === "alias_target"
        ? aliasJurisdiction
        : countryClass === "internal" || countryClass === "lookup_unavailable"
          ? siteJurisdiction
          : primaryJurisdiction;
    return base({
      effectiveJurisdiction,
      alignment: "internal_or_unknown",
    });
  }

  // Rule 5: unknown/internal country on public_api or page_read.
  if (countryClass === "internal" || countryClass === "lookup_unavailable") {
    return base({ alignment: "internal_or_unknown" });
  }

  // Rule 6: host/country alignment check on public_api or page_read.
  const isAliasVisitor = countryClass === "alias_target";
  const misalignedPrimaryToAlias = siteRole === "primary" && isAliasVisitor;
  const misalignedAliasToPrimary = siteRole === "alias" && !isAliasVisitor;

  if (!misalignedPrimaryToAlias && !misalignedAliasToPrimary) {
    return base({ alignment: "aligned" });
  }

  const targetRole: "primary" | "alias" = misalignedPrimaryToAlias ? "alias" : "primary";
  const targetJurisdiction: SiteJurisdiction =
    targetRole === "alias" ? aliasJurisdiction : primaryJurisdiction;

  const redirectEnabled = input.redirectEnabled ?? policy?.redirectEnabled ?? false;
  if (routeClass === "page_read" && redirectEnabled && cleanHost && aliasHostPairs) {
    const hostMap =
      targetRole === "alias" ? aliasHostPairs.primaryToAlias : aliasHostPairs.aliasToPrimary;
    if (hasOwn(hostMap, cleanHost)) {
      const redirectHost = hostMap[cleanHost] ?? null;
      if (redirectHost) {
        return base({
          effectiveJurisdiction: targetJurisdiction,
          alignment: "misaligned_blocked",
          action: targetRole === "alias" ? "redirect_alias" : "redirect_primary",
          status: 307,
          redirectHost,
        });
      }
    }
  }

  return base({
    effectiveJurisdiction: targetJurisdiction,
    alignment: "misaligned_served",
    action: targetRole === "alias" ? "header_alias_fallback" : "header_primary_fallback",
  });
}

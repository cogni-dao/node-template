// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/geo-perimeter/policy`
 * Purpose: Pure country tiering, default route classification, and the domain-neutral geo-access decision matrix.
 * Scope: Client/server safe; zero Node.js, FS, or node-specific country lists.
 * Invariants:
 *   - 451_BEATS_307: a `redirect`-tier visitor's write on the wrong host is refused before any redirect.
 *   - INFRA_BYPASS: `infra` routes always pass with `countMetric: false`.
 *   - CLOSED_REDIRECT_HOSTS: 307 targets are only the primary host or alias-role hosts from `aliasHostPairs`.
 *   - FAIL_CLOSED_WRITES: `restricted` and `lookup_unavailable` visitors get 451 on writes.
 * Side-effects: none
 * @public
 */

import { sanitizeHostname } from "./hosts";
import type {
  AliasHostPairs,
  GeoCountryList,
  GeoCountryTier,
  GeoDecision,
  GeoPolicyConfig,
  GeoRouteClassifierInput,
  GeoRouteKind,
  SiteRole,
} from "./types";

const ISO2_RE = /^[A-Z]{2}$/;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const DEFAULT_INFRA_PATHS = new Set([
  "/livez",
  "/readyz",
  "/version",
  "/api/metrics",
  "/api/v1/deploy/qualification",
]);

/** Marker for "the visitor's redirect rule has no deployed alias host". */
const UNRESOLVED = "\u0000unresolved";

interface CompiledPolicy {
  readonly blocked: ReadonlySet<string>;
  readonly restricted: ReadonlySet<string>;
  readonly redirectDefault: ReadonlySet<string>;
  readonly redirectRules: readonly ReadonlySet<string>[];
}

const compiledCache = new WeakMap<object, CompiledPolicy>();

function hasOwn(record: Readonly<Record<string, string>>, key: string): boolean {
  // biome-ignore lint/suspicious/noPrototypeBuiltins: ES2020 lib has no Object.hasOwn
  return Object.prototype.hasOwnProperty.call(record, key);
}

function toUpperCountrySet(codes: GeoCountryList | undefined): ReadonlySet<string> {
  if (!codes) return new Set();
  const out = new Set<string>();
  for (const raw of codes) {
    const code = raw.trim().toUpperCase();
    if (ISO2_RE.test(code)) out.add(code);
  }
  return out;
}

function compilePolicy(policy: GeoPolicyConfig | undefined): CompiledPolicy {
  if (!policy) {
    return { blocked: new Set(), restricted: new Set(), redirectDefault: new Set(), redirectRules: [] };
  }
  const cached = compiledCache.get(policy);
  if (cached) return cached;
  const compiled: CompiledPolicy = {
    blocked: toUpperCountrySet(policy.blockedCountries),
    restricted: toUpperCountrySet(policy.restrictedCountries),
    redirectDefault: toUpperCountrySet(policy.redirectCountries),
    redirectRules: (policy.redirectRules ?? []).map((rule) => toUpperCountrySet(rule.countries)),
  };
  compiledCache.set(policy, compiled);
  return compiled;
}

/** Tier plus the matched redirect rule (`index` into `redirectRules`, or `"default"` for `redirectCountries`). */
function classifyCountry(
  country: string | null | undefined,
  policy: GeoPolicyConfig | undefined,
  availability: "internal" | "lookup_unavailable",
): { readonly tier: GeoCountryTier; readonly rule: number | "default" | null } {
  if (!country) return { tier: availability, rule: null };
  const code = country.trim().toUpperCase();
  if (!ISO2_RE.test(code)) return { tier: availability, rule: null };
  const compiled = compilePolicy(policy);
  if (compiled.blocked.has(code)) return { tier: "blocked", rule: null };
  const ruleIndex = compiled.redirectRules.findIndex((set) => set.has(code));
  if (ruleIndex !== -1) return { tier: "redirect", rule: ruleIndex };
  if (compiled.redirectDefault.has(code)) return { tier: "redirect", rule: "default" };
  if (compiled.restricted.has(code)) return { tier: "restricted", rule: null };
  return { tier: "allowed", rule: null };
}

/**
 * Classify an ISO-3166-1 alpha-2 country code using node-supplied policy lists.
 * Precedence: `blocked` > `redirect` (`redirectRules` in order, then `redirectCountries`) > `restricted` > `allowed`.
 */
export function classifyCountryCode(
  country: string | null | undefined,
  policy?: GeoPolicyConfig | undefined,
  availability: "internal" | "lookup_unavailable" = "internal",
): GeoCountryTier {
  return classifyCountry(country, policy, availability).tier;
}

/** Default node-agnostic route classifier: `infra` paths, then `/api/*` as `api`/`read`/`write`, else `page`. */
export function classifyDefaultGeoRoute(input: GeoRouteClassifierInput): GeoRouteKind {
  const { pathname, hasAgentBearerSyntax } = input;
  if (DEFAULT_INFRA_PATHS.has(pathname)) return "infra";
  if (pathname === "/api" || pathname.startsWith("/api/")) {
    if (hasAgentBearerSyntax) return "api";
    return SAFE_METHODS.has(input.method.toUpperCase()) ? "read" : "write";
  }
  return "page";
}

/**
 * Evaluate the default geo-access decision for a single request.
 * Redirect targets come only from the closed host set in `aliasHostPairs`.
 */
export function evaluateGeoAccess(input: {
  readonly siteHost: string | null | undefined;
  readonly aliasHostPairs?: AliasHostPairs | undefined;
  readonly country?: string | null | undefined;
  /** Overrides tiering of `country`; pass `internal` / `lookup_unavailable` from visitor resolution. */
  readonly countryTier?: GeoCountryTier | undefined;
  readonly policy?: GeoPolicyConfig | undefined;
  readonly routeKind: GeoRouteKind;
  readonly method?: string | undefined;
  readonly redirectEnabled?: boolean | undefined;
}): GeoDecision {
  const { aliasHostPairs: pairs, policy, routeKind } = input;
  const method = (input.method ?? "GET").toUpperCase();
  const cleanHost = sanitizeHostname(input.siteHost);

  const primaryJurisdiction = policy?.primaryJurisdiction ?? "primary";
  const defaultAliasJurisdiction = policy?.aliasJurisdiction ?? "alias";
  const jurisdictionOfAlias = (host: string): string =>
    pairs && hasOwn(pairs.aliasJurisdictions, host)
      ? (pairs.aliasJurisdictions[host] as string)
      : defaultAliasJurisdiction;

  const isAliasSite = cleanHost !== null && pairs !== undefined && hasOwn(pairs.aliasToPrimary, cleanHost);
  const siteRole: SiteRole = isAliasSite ? "alias" : "primary";
  const siteJurisdiction = isAliasSite ? jurisdictionOfAlias(cleanHost as string) : primaryJurisdiction;

  const classified = classifyCountry(input.country, policy, "internal");
  const countryTier: GeoCountryTier = input.countryTier ?? classified.tier;
  const rule = input.countryTier === undefined || input.countryTier === classified.tier ? classified.rule : null;

  const base = (overrides: Partial<GeoDecision>): GeoDecision => ({
    routeKind,
    siteRole,
    siteJurisdiction,
    effectiveJurisdiction: siteJurisdiction,
    countryTier,
    alignment: "aligned",
    action: "pass",
    status: 200,
    redirectHost: null,
    countMetric: true,
    ...overrides,
  });
  const block = (): GeoDecision => base({ alignment: "misaligned_blocked", action: "block_451", status: 451 });

  if (routeKind === "infra") {
    return base({ alignment: "internal_or_unknown", countMetric: false });
  }
  if (countryTier === "blocked") return block();

  const isWrite = routeKind === "write" || (routeKind === "api" && !SAFE_METHODS.has(method));

  if (countryTier === "internal") return base({ alignment: "internal_or_unknown" });
  if (countryTier === "lookup_unavailable") {
    return isWrite ? block() : base({ alignment: "internal_or_unknown" });
  }
  if (countryTier === "restricted" && isWrite) return block();

  // Target host key for this visitor: the primary, a resolved alias host, or UNRESOLVED.
  let targetKey: string;
  let targetJurisdiction: string;
  if (countryTier === "redirect") {
    const ruleHost =
      rule === "default" ? (pairs?.defaultAliasHost ?? null) : typeof rule === "number" ? (pairs?.ruleAliasHosts[rule] ?? null) : null;
    const ruleLabel =
      typeof rule === "number" ? policy?.redirectRules?.[rule]?.jurisdiction?.trim() || undefined : undefined;
    targetKey = ruleHost ?? UNRESOLVED;
    targetJurisdiction = ruleLabel ?? (ruleHost ? jurisdictionOfAlias(ruleHost) : defaultAliasJurisdiction);
  } else {
    targetKey = "";
    targetJurisdiction = primaryJurisdiction;
  }
  const currentKey = isAliasSite ? (cleanHost as string) : "";

  if (routeKind === "api") {
    // Machine traffic is host-agnostic: no redirect, no misalignment accounting.
    return base({ effectiveJurisdiction: targetJurisdiction, alignment: "internal_or_unknown" });
  }

  if (currentKey === targetKey) {
    return base({ alignment: "aligned" });
  }

  const targetIsAlias = targetKey !== "";
  if (isWrite && countryTier === "redirect" && (policy?.blockMisalignedWrites ?? true)) {
    return base({ effectiveJurisdiction: targetJurisdiction, alignment: "misaligned_blocked", action: "block_451", status: 451 });
  }

  const redirectEnabled = input.redirectEnabled ?? policy?.redirectEnabled ?? false;
  const safeRedirectMethod = method === "GET" || method === "HEAD";
  if (routeKind === "page" && redirectEnabled && safeRedirectMethod && pairs && targetKey !== UNRESOLVED) {
    const redirectHost = targetIsAlias ? targetKey : pairs.primaryHost;
    const closed =
      redirectHost !== null &&
      redirectHost !== cleanHost &&
      (redirectHost === pairs.primaryHost || hasOwn(pairs.aliasToPrimary, redirectHost));
    if (closed) {
      return base({
        effectiveJurisdiction: targetJurisdiction,
        alignment: "misaligned_blocked",
        action: targetIsAlias ? "redirect_alias" : "redirect_primary",
        status: 307,
        redirectHost,
      });
    }
  }

  return base({
    effectiveJurisdiction: targetJurisdiction,
    alignment: "misaligned_served",
    action: targetIsAlias ? "header_alias_fallback" : "header_primary_fallback",
  });
}

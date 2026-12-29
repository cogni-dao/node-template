// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/geo-perimeter/types`
 * Purpose: Pure TypeScript contracts, enums, and observability event names for geo-perimeter policy and proxy wiring.
 * Scope: Zero runtime imports; safe for client and server bundles.
 * Invariants:
 *   - NODE_AGNOSTIC: defines no node names, region names, product terms, or node-specific country lists.
 *   - NO_RAW_IP_LOGS: `GeoPerimeterEvent` and `VisitorGeoResolution` carry zero raw IP fields.
 * Side-effects: none
 * @public
 */

/** Which kind of host served the request: the `APP_BASE_URL` primary or one of `APP_ALIAS_HOSTS`. */
export type SiteRole = "primary" | "alias";

/**
 * Visitor classification. `blocked`, `redirect`, `restricted`, `allowed` come from node-owned country lists;
 * `internal` means no public peer header (in-cluster caller); `lookup_unavailable` means a public caller whose country is unknown.
 */
export const GEO_COUNTRY_TIERS = [
  "blocked",
  "redirect",
  "restricted",
  "allowed",
  "internal",
  "lookup_unavailable",
] as const;
export type GeoCountryTier = (typeof GEO_COUNTRY_TIERS)[number];

/** Request kind. `infra` bypasses geo; `page` is the only kind that redirects; `api` is host-agnostic machine traffic. */
export const GEO_ROUTE_KINDS = ["infra", "read", "write", "api", "page"] as const;
export type GeoRouteKind = (typeof GEO_ROUTE_KINDS)[number];

export const GEO_ALIGNMENTS = [
  "aligned",
  "misaligned_blocked",
  "misaligned_served",
  "internal_or_unknown",
] as const;
export type GeoAlignment = (typeof GEO_ALIGNMENTS)[number];

export const GEO_ACTIONS = [
  "pass",
  "redirect_alias",
  "redirect_primary",
  "block_451",
  "header_alias_fallback",
  "header_primary_fallback",
] as const;
export type GeoAction = (typeof GEO_ACTIONS)[number];

export const GEO_PERIMETER_EVENTS = {
  /** Emitted once per helper instance on the first non-infra request, only when a GeoIP lookup is configured. */
  GEO_SELF_TEST: "geo.perimeter.self_test",
  /** Emitted on misaligned_blocked, misaligned_served, or geoip/header mismatch. Never carries raw IPs. */
  GEO_ACCESS: "geo.perimeter.access",
} as const;

/** ISO-3166-1 alpha-2 codes (case-insensitive; invalid entries are ignored). */
export type GeoCountryList = readonly string[] | ReadonlySet<string>;

/**
 * Route a country set to one alias host. `aliasHost` must be listed in `APP_ALIAS_HOSTS`; `aliasSuffix` matches the alias
 * whose first DNS label carries `-<aliasSuffix>` (env suffixes `-test`/`-preview`/`-dev` preserved). A rule naming
 * neither uses the default alias. A rule that names a host or suffix that does not resolve never redirects.
 */
export interface GeoRedirectRule {
  readonly countries: GeoCountryList;
  readonly aliasHost?: string | undefined;
  readonly aliasSuffix?: string | undefined;
  readonly jurisdiction?: string | undefined;
}

export interface GeoAccessHeaders {
  readonly siteJurisdiction: string;
  readonly effectiveJurisdiction: string;
  readonly visitorCountry: string;
  readonly countryTier: string;
  readonly alignment: string;
}

export interface AliasHostPairs {
  readonly primaryHost: string | null;
  readonly aliasHosts: readonly string[];
  /** `-<aliasLabel>` match, else `aliasHosts[0]` when no `aliasLabel`, else null. */
  readonly defaultAliasHost: string | null;
  /** Index-aligned with `GeoPolicyConfig.redirectRules`; null = unresolved (never redirects). */
  readonly ruleAliasHosts: readonly (string | null)[];
  readonly primaryToAlias: Readonly<Record<string, string>>;
  /** Every alias-role host -> primary. Hosts absent here act as primary. */
  readonly aliasToPrimary: Readonly<Record<string, string>>;
  readonly aliasJurisdictions: Readonly<Record<string, string>>;
}

export interface GeoRouteClassifierInput {
  readonly pathname: string;
  readonly method: string;
  readonly hasAgentBearerSyntax: boolean;
}

export interface VisitorGeoResolution {
  readonly country: string | null;
  readonly countryTier: GeoCountryTier;
  readonly source: "geoip" | "cf_header" | "geoip_cf_conflict" | "none" | "error";
  readonly mismatch: boolean;
  readonly geoipCountry: string | null;
  readonly cfCountry: string | null;
}

export interface GeoDecision {
  readonly routeKind: GeoRouteKind;
  readonly siteRole: SiteRole;
  readonly siteJurisdiction: string;
  readonly effectiveJurisdiction: string;
  readonly countryTier: GeoCountryTier;
  readonly alignment: GeoAlignment;
  readonly action: GeoAction;
  readonly status: 200 | 307 | 451;
  readonly redirectHost: string | null;
  readonly countMetric: boolean;
}

export interface GeoCustomPolicyInput {
  readonly method: string;
  readonly pathname: string;
  readonly search: string;
  readonly host: string | null;
  readonly headers: Pick<Headers, "get">;
  readonly visitor: VisitorGeoResolution;
  readonly hostPairs: AliasHostPairs;
  readonly hasAgentBearerSyntax: boolean;
  readonly routeKind: GeoRouteKind;
  readonly defaultDecision: GeoDecision;
}

/**
 * Node-local rule hook. Return a decision to replace the default, or null/undefined to keep it.
 * Must be pure and total: an exception propagates. Never called for `infra` routes.
 */
export type GeoCustomPolicyEvaluator = (
  input: GeoCustomPolicyInput,
) => GeoDecision | null | undefined;

export interface GeoPolicyConfig {
  /** 451 on every non-infra route. */
  readonly blockedCountries?: GeoCountryList | undefined;
  /** Reads served, writes 451. */
  readonly restrictedCountries?: GeoCountryList | undefined;
  /** Single-alias shorthand: these countries belong on the default alias host. */
  readonly redirectCountries?: GeoCountryList | undefined;
  /** Multi-alias routing, evaluated in order before `redirectCountries`. */
  readonly redirectRules?: readonly GeoRedirectRule[] | undefined;
  readonly aliasLabel?: string | undefined;
  /** Label for the primary host (default `"primary"`). */
  readonly primaryJurisdiction?: string | undefined;
  /** Label for alias hosts without a rule jurisdiction (default `"alias"`). */
  readonly aliasJurisdiction?: string | undefined;
  readonly headerPrefix?: string | undefined;
  readonly headerOverrides?: Partial<GeoAccessHeaders> | undefined;
  /** Allow 307 on misaligned `page` GET/HEAD (default false). */
  readonly redirectEnabled?: boolean | undefined;
  /** 451 on a `redirect`-tier visitor's write on the wrong host (default true). */
  readonly blockMisalignedWrites?: boolean | undefined;
  readonly trustCloudflareHeaders?: boolean | undefined;
  /** Replaces the default Cloudflare IPv4/IPv6 CIDRs for the peer trust gate. */
  readonly trustedProxyCidrs?: readonly string[] | undefined;
  readonly classifyRoute?: ((input: GeoRouteClassifierInput) => GeoRouteKind) | undefined;
  readonly evaluateCustomPolicy?: GeoCustomPolicyEvaluator | undefined;
}

export type GeoPerimeterEvent =
  | {
      readonly event: typeof GEO_PERIMETER_EVENTS.GEO_SELF_TEST;
      readonly ok: boolean;
      readonly sampleCountry: string | null;
      readonly error?: string | undefined;
    }
  | {
      readonly event: typeof GEO_PERIMETER_EVENTS.GEO_ACCESS;
      readonly route: string;
      readonly method: string;
      readonly routeKind: GeoRouteKind;
      readonly siteJurisdiction: string;
      readonly effectiveJurisdiction: string;
      readonly country: string | null;
      readonly countryTier: GeoCountryTier;
      readonly alignment: GeoAlignment;
      readonly action: GeoAction;
      readonly status: 200 | 307 | 451;
      readonly mismatch: boolean;
      readonly geoipCountry?: string | null | undefined;
      readonly cfCountry?: string | null | undefined;
    };

// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/geo-perimeter/types`
 * Purpose: Pure TypeScript contracts, enums, and observability event names for geo-perimeter policy and proxy wiring.
 * Scope: Zero runtime imports; safe for client and server bundles.
 * Invariants:
 *   - NODE_AGNOSTIC: defines no node names and no node-specific country lists.
 *   - NO_RAW_IP_LOGS: `GeoPerimeterEvent` carries zero raw IP fields.
 * Side-effects: none
 * @public
 */

export type SiteJurisdiction = "primary" | "alias" | "global" | "us" | (string & {});

export const GEO_COUNTRY_CLASSES = [
  "alias_target",
  "restricted_full",
  "restricted_close_only",
  "frontend_only",
  "allowed",
  "internal",
  "lookup_unavailable",
] as const;
export type GeoCountryClass = (typeof GEO_COUNTRY_CLASSES)[number];

export const GEO_ROUTE_CLASSES = [
  "infra",
  "open_write",
  "exit_write",
  "guarded_write",
  "public_api",
  "agent_api",
  "session_api",
  "page_read",
] as const;
export type GeoRouteClass = (typeof GEO_ROUTE_CLASSES)[number];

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
  /** Emitted once per helper instance on the first non-infra request. Fields: ok, sampleCountry, error?. */
  GEO_SELF_TEST: "geo.perimeter.self_test",
  /** Emitted on misaligned_blocked, misaligned_served, or geoip/cf mismatch. Never carries raw IPs. */
  GEO_ACCESS: "geo.perimeter.access",
} as const;

export interface GeoAccessHeaders {
  readonly siteJurisdiction: string;
  readonly effectiveJurisdiction: string;
  readonly visitorCountry: string;
  readonly countryClass: string;
  readonly alignment: string;
}

export interface AliasHostPairs {
  readonly primaryHost: string | null;
  readonly aliasHosts: readonly string[];
  readonly primaryToAlias: Readonly<Record<string, string>>;
  readonly aliasToPrimary: Readonly<Record<string, string>>;
}

export interface GeoRouteClassifierInput {
  readonly pathname: string;
  readonly method: string;
  readonly hasAgentBearerSyntax: boolean;
}

export interface GeoPolicyConfig {
  readonly fullBlockCountries?: readonly string[] | ReadonlySet<string> | undefined;
  readonly closeOnlyCountries?: readonly string[] | ReadonlySet<string> | undefined;
  readonly aliasTargetCountries?: readonly string[] | ReadonlySet<string> | undefined;
  readonly frontendOnlyCountries?: readonly string[] | ReadonlySet<string> | undefined;
  readonly aliasLabel?: string | undefined;
  readonly primaryJurisdiction?: SiteJurisdiction | undefined;
  readonly aliasJurisdiction?: SiteJurisdiction | undefined;
  readonly headerPrefix?: string | undefined;
  readonly headerOverrides?: Partial<GeoAccessHeaders> | undefined;
  readonly redirectEnabled?: boolean | undefined;
  readonly trustCloudflareHeaders?: boolean | undefined;
  readonly aliasTargetBlocksOpenWrite?: boolean | undefined;
  readonly classifyRoute?: ((input: GeoRouteClassifierInput) => GeoRouteClass) | undefined;
}

export interface GeoDecision {
  readonly routeClass: GeoRouteClass;
  readonly siteRole: "primary" | "alias";
  readonly siteJurisdiction: SiteJurisdiction;
  readonly effectiveJurisdiction: SiteJurisdiction;
  readonly countryClass: GeoCountryClass;
  readonly alignment: GeoAlignment;
  readonly action: GeoAction;
  readonly status: 200 | 307 | 451;
  readonly redirectHost: string | null;
  readonly countMetric: boolean;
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
      readonly siteJurisdiction: SiteJurisdiction;
      readonly effectiveJurisdiction: SiteJurisdiction;
      readonly country: string | null;
      readonly countryClass: GeoCountryClass;
      readonly alignment: GeoAlignment;
      readonly action: GeoAction;
      readonly status: 200 | 307 | 451;
      readonly mismatch: boolean;
      readonly geoipCountry?: string | null | undefined;
      readonly cfCountry?: string | null | undefined;
    };

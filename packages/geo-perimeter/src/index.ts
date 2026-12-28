// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/geo-perimeter`
 * Purpose: Pure, client/server-safe root surface for geo-perimeter policy, host pairing, and header helpers.
 * Scope: Re-exports only. Zero Node.js, FS, or `geoip-country` imports.
 * Side-effects: none
 * @public
 */

export {
  buildSanitizedGeoHeaders,
  createGeoHeaderNames,
  DEFAULT_GEO_HEADER_PREFIX,
  normalizeHeaderPrefix,
  stripGeoHeaders,
} from "./headers";
export {
  createAliasHostPairs,
  parseAppAliasHosts,
  resolveRequestHostname,
  sanitizeHostname,
} from "./hosts";
export {
  classifyCountryCode,
  classifyDefaultGeoRoute,
  evaluateGeoAccess,
} from "./policy";
export {
  GEO_ACTIONS,
  GEO_ALIGNMENTS,
  GEO_COUNTRY_CLASSES,
  GEO_PERIMETER_EVENTS,
  GEO_ROUTE_CLASSES,
  type AliasHostPairs,
  type GeoAccessHeaders,
  type GeoAction,
  type GeoAlignment,
  type GeoCountryClass,
  type GeoDecision,
  type GeoPerimeterEvent,
  type GeoPolicyConfig,
  type GeoRouteClass,
  type GeoRouteClassifierInput,
  type SiteJurisdiction,
} from "./types";

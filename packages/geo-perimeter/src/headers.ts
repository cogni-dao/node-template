// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/geo-perimeter/headers`
 * Purpose: Configurable geo header naming, inbound spoofing strip, and sanitized header emission.
 * Scope: Client/server safe; zero Node.js or IO imports.
 * Invariants:
 *   - STRIP_BEFORE_SET: incoming headers sharing `headerPrefix` (or explicit overrides) are always stripped first.
 *   - IMMUTABLE_INPUT: never mutates the caller's `Headers` instance.
 * Side-effects: none
 * @public
 */

import type { GeoAccessHeaders, GeoDecision } from "./types";

export const DEFAULT_GEO_HEADER_PREFIX = "x-cogni-geo-";

const ISO2_RE = /^[A-Z]{2}$/;

/** Normalize a geo header prefix (lowercased, trimmed, trailing `-`). */
export function normalizeHeaderPrefix(prefix?: string | undefined): string {
  const trimmed = (prefix ?? "").trim().toLowerCase();
  if (!trimmed) return DEFAULT_GEO_HEADER_PREFIX;
  return trimmed.endsWith("-") ? trimmed : `${trimmed}-`;
}

/** Build the resolved geo header name table from `headerPrefix` and optional overrides. */
export function createGeoHeaderNames(
  headerPrefix?: string | undefined,
  overrides?: Partial<GeoAccessHeaders> | undefined,
): GeoAccessHeaders {
  const prefix = normalizeHeaderPrefix(headerPrefix);
  return {
    siteJurisdiction: (overrides?.siteJurisdiction ?? `${prefix}site-jurisdiction`).toLowerCase(),
    effectiveJurisdiction: (
      overrides?.effectiveJurisdiction ?? `${prefix}effective-jurisdiction`
    ).toLowerCase(),
    visitorCountry: (overrides?.visitorCountry ?? `${prefix}visitor-country`).toLowerCase(),
    countryClass: (overrides?.countryClass ?? `${prefix}country-class`).toLowerCase(),
    alignment: (overrides?.alignment ?? `${prefix}alignment`).toLowerCase(),
  };
}

/**
 * Clone `incoming` and delete every header starting with `headerPrefix`
 * plus any explicit `extraNames`. Prevents inbound header spoofing.
 */
export function stripGeoHeaders(
  incoming: Headers,
  headerPrefix?: string | undefined,
  extraNames?: readonly string[] | undefined,
): Headers {
  const prefix = normalizeHeaderPrefix(headerPrefix);
  const extras = new Set((extraNames ?? []).map((n) => n.toLowerCase()));
  const sanitized = new Headers(incoming);
  const toDelete: string[] = [];
  sanitized.forEach((_value, name) => {
    const lower = name.toLowerCase();
    if (lower.startsWith(prefix) || extras.has(lower)) {
      toDelete.push(name);
    }
  });
  for (const name of toDelete) {
    sanitized.delete(name);
  }
  return sanitized;
}

/**
 * Strip inbound geo headers and write the trusted server-computed geo decision headers.
 */
export function buildSanitizedGeoHeaders(
  incoming: Headers,
  decision: GeoDecision,
  country: string | null,
  options?: {
    readonly headerPrefix?: string | undefined;
    readonly headerOverrides?: Partial<GeoAccessHeaders> | undefined;
  },
): Headers {
  const headerNames = createGeoHeaderNames(options?.headerPrefix, options?.headerOverrides);
  const sanitized = stripGeoHeaders(incoming, options?.headerPrefix, [
    headerNames.siteJurisdiction,
    headerNames.effectiveJurisdiction,
    headerNames.visitorCountry,
    headerNames.countryClass,
    headerNames.alignment,
  ]);
  sanitized.set(headerNames.siteJurisdiction, decision.siteJurisdiction);
  sanitized.set(headerNames.effectiveJurisdiction, decision.effectiveJurisdiction);
  sanitized.set(headerNames.countryClass, decision.countryClass);
  sanitized.set(headerNames.alignment, decision.alignment);
  if (country) {
    const code = country.trim().toUpperCase();
    if (ISO2_RE.test(code)) {
      sanitized.set(headerNames.visitorCountry, code);
    }
  }
  return sanitized;
}

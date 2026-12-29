// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/geo-perimeter/geoip`
 * Purpose: Opt-in offline country lookup backed by the optional peer `geoip-country`, plus a startup self-test (`8.8.8.8 -> "US"`).
 * Scope: Node.js server-only. Nothing here runs unless a consumer calls `createGeoIpCountryLookup()`.
 * Invariants:
 *   - ZERO_MANDATORY_GEOIP: `geoip-country` is an optional peer; no module-scope import or `createRequire` call.
 *   - LAZY_GEOIP_LOAD: the module (and its 8.6 MB of `.dat` files) loads on the first lookup, never at creation.
 *   - NO_FS_WATCHER: never invokes `geoip-country`'s `startWatchingDataUpdate()`.
 * Side-effects: synchronous read of `geoip-country/data/*.dat` on the first lookup per process.
 * Notes: a Next.js consumer must keep `@cogni/geo-perimeter` and `geoip-country` in `serverExternalPackages`
 *   and trace `**\/node_modules/geoip-country/**\/*`; a bundled `createRequire` cannot resolve the peer.
 * @public
 */

import { createRequire } from "node:module";

interface GeoIpCountryModule {
  lookup(ip: string): { readonly country?: string | null | undefined } | null;
}

export type GeoCountryLookupFn = (ip: string) => string | null;

export interface GeoIpSelfTestResult {
  readonly ok: boolean;
  readonly sampleCountry: string | null;
  readonly error?: string | undefined;
}

/** Thrown by `createGeoIpCountryLookup()` when the optional peer `geoip-country` is not installed. */
export class GeoIpModuleUnavailableError extends Error {
  readonly code = "GEOIP_MODULE_UNAVAILABLE" as const;

  constructor(cause?: unknown) {
    super(
      "geoip-country is not installed. Add it to the consuming app's dependencies to enable offline GeoIP lookup, or omit lookupCountry to resolve from verified cf-ipcountry.",
    );
    this.name = "GeoIpModuleUnavailableError";
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

const GEOIP_MODULE_ID = "geoip-country";
const ISO2_RE = /^[A-Z]{2}$/;

/**
 * Create a lookup backed by the optional peer `geoip-country`.
 * Resolves the module path now (cheap, no data load) and throws `GeoIpModuleUnavailableError` when it is missing.
 * The module and its binary data load on the first call of the returned function.
 */
export function createGeoIpCountryLookup(): GeoCountryLookupFn {
  const requireFromHere = createRequire(import.meta.url);
  try {
    requireFromHere.resolve(GEOIP_MODULE_ID);
  } catch (error) {
    throw new GeoIpModuleUnavailableError(error);
  }
  let loaded: GeoIpCountryModule | null = null;
  return (ip: string) => {
    if (loaded === null) {
      loaded = requireFromHere(GEOIP_MODULE_ID) as GeoIpCountryModule;
    }
    const code = loaded.lookup(ip)?.country?.trim().toUpperCase();
    if (!code || !ISO2_RE.test(code)) return null;
    return code;
  };
}

const selfTestCache = new WeakMap<GeoCountryLookupFn, GeoIpSelfTestResult>();

/**
 * Verify a lookup resolves `8.8.8.8 -> "US"`. Cached per lookup function. Never throws.
 */
export function runGeoIpSelfTest(lookupCountry: GeoCountryLookupFn): GeoIpSelfTestResult {
  const cached = selfTestCache.get(lookupCountry);
  if (cached) return cached;
  let result: GeoIpSelfTestResult;
  try {
    const sampleCountry = lookupCountry("8.8.8.8");
    result = {
      ok: sampleCountry === "US",
      sampleCountry,
      ...(sampleCountry === "US" ? {} : { error: "unexpected_sample_country" }),
    };
  } catch (error) {
    result = {
      ok: false,
      sampleCountry: null,
      error: error instanceof Error ? error.name : "geoip_load_error",
    };
  }
  selfTestCache.set(lookupCountry, result);
  return result;
}

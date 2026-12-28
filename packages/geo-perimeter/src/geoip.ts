// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni-dao/geo-perimeter/geoip`
 * Purpose: Lazy OSS `geoip-country` loader and startup self-test (`8.8.8.8 -> "US"`).
 * Scope: Node.js server-only.
 * Invariants:
 *   - LAZY_GEOIP_LOAD: `geoip-country` is never imported or loaded until the first lookup or self-test.
 *   - NO_FS_WATCHER: never invokes `geoip-country`'s `startWatchingDataUpdate()`.
 * Side-effects: lazy synchronous read of `geoip-country/data/*.dat` on first lookup per process.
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

const ISO2_RE = /^[A-Z]{2}$/;
const requireFromHere = createRequire(import.meta.url);

let cachedModule: GeoIpCountryModule | null = null;
let cachedSelfTest: GeoIpSelfTestResult | null = null;

function loadGeoIpCountry(): GeoIpCountryModule {
  if (cachedModule === null) {
    cachedModule = requireFromHere("geoip-country") as GeoIpCountryModule;
  }
  return cachedModule;
}

/** Lazy default lookup backed by `geoip-country` (zero `fsWatcher`). */
export const defaultGeoCountryLookup: GeoCountryLookupFn = (ip: string) => {
  const hit = loadGeoIpCountry().lookup(ip);
  const code = hit?.country?.trim().toUpperCase();
  if (!code || !ISO2_RE.test(code)) return null;
  return code;
};

/**
 * Verify that `geoip-country` loaded its binary `.dat` files and resolves `8.8.8.8 -> "US"`.
 * Cached lazily per process for `defaultGeoCountryLookup`. Never throws.
 */
export function runGeoIpSelfTest(
  lookupCountry: GeoCountryLookupFn = defaultGeoCountryLookup,
): GeoIpSelfTestResult {
  if (lookupCountry === defaultGeoCountryLookup && cachedSelfTest !== null) {
    return cachedSelfTest;
  }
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
  if (lookupCountry === defaultGeoCountryLookup) {
    cachedSelfTest = result;
  }
  return result;
}

/** Reset the cached self-test result (tests only). */
export function _resetGeoIpSelfTestCacheForTest(): void {
  cachedSelfTest = null;
}

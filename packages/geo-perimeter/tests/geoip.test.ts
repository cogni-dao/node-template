// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

const geoipEntry = createRequire(import.meta.url).resolve("geoip-country");

afterEach(() => {
  vi.doUnmock("node:module");
  vi.resetModules();
});

describe("createGeoIpCountryLookup (opt-in optional peer)", () => {
  it("does not load geoip-country at import or creation, only on the first lookup", async () => {
    const cjsCache = createRequire(import.meta.url).cache;
    delete cjsCache[geoipEntry];
    const { createGeoIpCountryLookup, createVisitorGeoResolver, runGeoIpSelfTest } = await import(
      "../src/server"
    );
    createVisitorGeoResolver().resolve(new Headers({ "x-real-ip": "172.64.1.1", "cf-ipcountry": "DE" }));
    expect(cjsCache[geoipEntry]).toBeUndefined();

    const lookup = createGeoIpCountryLookup();
    expect(cjsCache[geoipEntry]).toBeUndefined();

    expect(runGeoIpSelfTest(lookup)).toEqual({ ok: true, sampleCountry: "US" });
    expect(cjsCache[geoipEntry]).toBeDefined();
    expect(lookup("10.0.0.1")).toBeNull();
  });

  it("throws GeoIpModuleUnavailableError when the optional peer cannot be resolved", async () => {
    vi.doMock("node:module", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:module")>();
      return {
        ...actual,
        createRequire: (url: string | URL) => {
          const real = actual.createRequire(url);
          const fake = ((id: string) => real(id)) as NodeJS.Require;
          fake.resolve = ((id: string) => {
            const error = new Error(`Cannot find module '${id}'`) as Error & { code?: string };
            error.code = "MODULE_NOT_FOUND";
            throw error;
          }) as NodeJS.RequireResolve;
          return fake;
        },
      };
    });
    const { createGeoIpCountryLookup, GeoIpModuleUnavailableError } = await import("../src/geoip");
    let caught: unknown;
    try {
      createGeoIpCountryLookup();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GeoIpModuleUnavailableError);
    expect(caught).toMatchObject({ code: "GEOIP_MODULE_UNAVAILABLE", name: "GeoIpModuleUnavailableError" });
  });
});

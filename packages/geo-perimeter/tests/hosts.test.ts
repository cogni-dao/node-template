// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
  createAliasHostPairs,
  parseAppAliasHosts,
  resolveRequestHostname,
  sanitizeHostname,
} from "../src/index";

describe("parseAppAliasHosts", () => {
  it("lowercases, trims, deduplicates, and rejects invalid/internal hosts and raw IPs", () => {
    expect(
      parseAppAliasHosts(
        "  App-US.Example.ORG , app-eu.example.org, app-us.example.org, localhost, 127.0.0.1, 203.0.113.10, [::1], bad host, evil.org/path, trailing.org. ",
      ),
    ).toEqual(["app-us.example.org", "app-eu.example.org"]);
  });

  it("returns empty array for undefined or blank values", () => {
    expect(parseAppAliasHosts(undefined)).toEqual([]);
    expect(parseAppAliasHosts("   ,  ")).toEqual([]);
  });
});

const EMPTY_EXTRAS = { defaultAliasHost: null, ruleAliasHosts: [], aliasJurisdictions: {} };

describe("createAliasHostPairs", () => {
  it("pairs production hosts dynamically with aliasLabel", () => {
    expect(
      createAliasHostPairs({
        baseUrl: "https://app.cognidao.org",
        aliasHosts: "app-us.cognidao.org",
        aliasLabel: "us",
      }),
    ).toEqual({
      primaryHost: "app.cognidao.org",
      aliasHosts: ["app-us.cognidao.org"],
      defaultAliasHost: "app-us.cognidao.org",
      ruleAliasHosts: [],
      primaryToAlias: { "app.cognidao.org": "app-us.cognidao.org" },
      aliasToPrimary: { "app-us.cognidao.org": "app.cognidao.org" },
      aliasJurisdictions: {},
    });
  });

  it("preserves -test, -preview, and -dev suffixes when matching aliasLabel", () => {
    for (const suffix of ["-test", "-preview", "-dev"]) {
      const primary = `app${suffix}.cognidao.org`;
      const alias = `app-us${suffix}.cognidao.org`;
      expect(
        createAliasHostPairs({
          baseUrl: `https://${primary}/some/path`,
          aliasHosts: [`app-eu${suffix}.cognidao.org`, alias],
          aliasLabel: "us",
        }),
      ).toMatchObject({
        primaryHost: primary,
        defaultAliasHost: alias,
        primaryToAlias: { [primary]: alias },
        aliasToPrimary: { [alias]: primary },
      });
    }
  });

  it("fails closed when aliasLabel does not match boundary or env suffix", () => {
    expect(
      createAliasHostPairs({
        baseUrl: "https://app.cognidao.org",
        aliasHosts: ["app-australia.cognidao.org", "app-eu.cognidao.org"],
        aliasLabel: "us",
      }),
    ).toEqual({
      primaryHost: "app.cognidao.org",
      aliasHosts: ["app-australia.cognidao.org", "app-eu.cognidao.org"],
      primaryToAlias: {},
      aliasToPrimary: {},
      ...EMPTY_EXTRAS,
    });
    expect(
      createAliasHostPairs({
        baseUrl: "https://app-test.cognidao.org",
        aliasHosts: ["app-us.cognidao.org"],
        aliasLabel: "us",
      }),
    ).toMatchObject({ defaultAliasHost: null, primaryToAlias: {}, aliasToPrimary: {} });
  });

  it("maps first alias when aliasLabel is omitted and all aliases back to primary", () => {
    expect(
      createAliasHostPairs({
        baseUrl: "https://app.cognidao.org",
        aliasHosts: ["app-us.cognidao.org", "app-eu.cognidao.org"],
      }),
    ).toEqual({
      primaryHost: "app.cognidao.org",
      aliasHosts: ["app-us.cognidao.org", "app-eu.cognidao.org"],
      defaultAliasHost: "app-us.cognidao.org",
      ruleAliasHosts: [],
      primaryToAlias: { "app.cognidao.org": "app-us.cognidao.org" },
      aliasToPrimary: {
        "app-us.cognidao.org": "app.cognidao.org",
        "app-eu.cognidao.org": "app.cognidao.org",
      },
      aliasJurisdictions: {},
    });
  });

  it("resolves two redirect rules to two aliases, keeping env suffixes and rule jurisdictions", () => {
    for (const suffix of ["", "-test", "-preview"]) {
      const primary = `app${suffix}.cognidao.org`;
      const aliasA = `app-aa${suffix}.cognidao.org`;
      const aliasB = `app-bb${suffix}.cognidao.org`;
      const pairs = createAliasHostPairs({
        baseUrl: `https://${primary}`,
        aliasHosts: [aliasA, aliasB, `app-cc${suffix}.cognidao.org`],
        redirectRules: [
          { countries: ["US"], aliasSuffix: "aa", jurisdiction: "region-a" },
          { countries: ["DE"], aliasSuffix: "-bb" },
        ],
      });
      expect(pairs.ruleAliasHosts).toEqual([aliasA, aliasB]);
      expect(pairs.defaultAliasHost).toBe(`app-aa${suffix}.cognidao.org`);
      expect(pairs.aliasJurisdictions).toEqual({ [aliasA]: "region-a" });
      // Rules present: only targeted aliases take the alias role; the untargeted cc alias acts as primary.
      expect(pairs.aliasToPrimary).toEqual({ [aliasA]: primary, [aliasB]: primary });
    }
  });

  it("leaves a rule unresolved (null) when its host or suffix is not deployed, never falling back to the default alias", () => {
    const pairs = createAliasHostPairs({
      baseUrl: "https://app.cognidao.org",
      aliasHosts: ["app-aa.cognidao.org"],
      aliasLabel: "aa",
      redirectRules: [
        { countries: ["US"], aliasSuffix: "zz" },
        { countries: ["DE"], aliasHost: "evil.example.org" },
        { countries: ["FR"], aliasHost: "APP-AA.cognidao.org:443" },
        { countries: ["JP"] },
      ],
    });
    expect(pairs.ruleAliasHosts).toEqual([null, null, "app-aa.cognidao.org", "app-aa.cognidao.org"]);
    expect(pairs.aliasToPrimary).toEqual({ "app-aa.cognidao.org": "app.cognidao.org" });
  });

  it("handles single-host and empty configurations cleanly", () => {
    expect(createAliasHostPairs({ baseUrl: "https://app.cognidao.org" })).toEqual({
      primaryHost: "app.cognidao.org",
      aliasHosts: [],
      primaryToAlias: {},
      aliasToPrimary: {},
      ...EMPTY_EXTRAS,
    });
    expect(createAliasHostPairs({ redirectRules: [{ countries: ["US"] }] })).toEqual({
      primaryHost: null,
      aliasHosts: [],
      primaryToAlias: {},
      aliasToPrimary: {},
      ...EMPTY_EXTRAS,
      ruleAliasHosts: [null],
    });
  });

  it("excludes primary host if repeated inside aliasHosts", () => {
    expect(
      createAliasHostPairs({
        baseUrl: "https://app.cognidao.org",
        aliasHosts: "app.cognidao.org, app-us.cognidao.org",
      }),
    ).toMatchObject({
      primaryHost: "app.cognidao.org",
      aliasHosts: ["app-us.cognidao.org"],
      primaryToAlias: { "app.cognidao.org": "app-us.cognidao.org" },
      aliasToPrimary: { "app-us.cognidao.org": "app.cognidao.org" },
    });
  });
});

describe("sanitizeHostname & resolveRequestHostname", () => {
  it("strips valid ports and rejects injection or malformed ports", () => {
    expect(sanitizeHostname("App.Cognidao.ORG:443")).toBe("app.cognidao.org");
    expect(sanitizeHostname("[::1]:3200")).toBe("::1");
    expect(sanitizeHostname("evil.org/path")).toBeNull();
    expect(sanitizeHostname("evil.org@app.cognidao.org")).toBeNull();
    expect(sanitizeHostname("app.cognidao.org:abc")).toBeNull();
    expect(sanitizeHostname("app.cognidao.org?x=1")).toBeNull();
    expect(sanitizeHostname("app.cognidao.org\\bad")).toBeNull();
  });

  it("never echoes untrusted X-Forwarded-Host when allowedHosts is provided", () => {
    const allowed = new Set(["app.cognidao.org", "app-us.cognidao.org"]);
    expect(resolveRequestHostname("localhost:3200", "evil.org", { allowedHosts: allowed })).toBe(
      "localhost",
    );
    expect(
      resolveRequestHostname("localhost:3200", "app-us.cognidao.org", { allowedHosts: allowed }),
    ).toBe("app-us.cognidao.org");
    expect(
      resolveRequestHostname("app.cognidao.org", "evil.org", { allowedHosts: allowed }),
    ).toBe("app.cognidao.org");
  });
});

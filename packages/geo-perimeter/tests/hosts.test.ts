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
      primaryToAlias: { "app.cognidao.org": "app-us.cognidao.org" },
      aliasToPrimary: { "app-us.cognidao.org": "app.cognidao.org" },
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
      ).toEqual({
        primaryHost: primary,
        aliasHosts: [`app-eu${suffix}.cognidao.org`, alias],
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
    });
    expect(
      createAliasHostPairs({
        baseUrl: "https://app-test.cognidao.org",
        aliasHosts: ["app-us.cognidao.org"],
        aliasLabel: "us",
      }),
    ).toEqual({
      primaryHost: "app-test.cognidao.org",
      aliasHosts: ["app-us.cognidao.org"],
      primaryToAlias: {},
      aliasToPrimary: {},
    });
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
      primaryToAlias: { "app.cognidao.org": "app-us.cognidao.org" },
      aliasToPrimary: {
        "app-us.cognidao.org": "app.cognidao.org",
        "app-eu.cognidao.org": "app.cognidao.org",
      },
    });
  });

  it("handles single-host and empty configurations cleanly", () => {
    expect(createAliasHostPairs({ baseUrl: "https://app.cognidao.org" })).toEqual({
      primaryHost: "app.cognidao.org",
      aliasHosts: [],
      primaryToAlias: {},
      aliasToPrimary: {},
    });
    expect(createAliasHostPairs({})).toEqual({
      primaryHost: null,
      aliasHosts: [],
      primaryToAlias: {},
      aliasToPrimary: {},
    });
  });

  it("excludes primary host if repeated inside aliasHosts", () => {
    expect(
      createAliasHostPairs({
        baseUrl: "https://app.cognidao.org",
        aliasHosts: "app.cognidao.org, app-us.cognidao.org",
      }),
    ).toEqual({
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

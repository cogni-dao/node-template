// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
  buildSanitizedGeoHeaders,
  classifyCountryCode,
  classifyDefaultGeoRoute,
  createAliasHostPairs,
  DEFAULT_GEO_HEADER_PREFIX,
  evaluateGeoAccess,
  type GeoPolicyConfig,
  type GeoRouteKind,
  stripGeoHeaders,
} from "../src/index";

const TEST_POLICY: GeoPolicyConfig = {
  blockedCountries: ["QQ"],
  restrictedCountries: ["ZZ"],
  redirectCountries: ["AA"],
  aliasLabel: "alt",
};

const TEST_PAIRS = createAliasHostPairs({
  baseUrl: "https://app.cognidao.org",
  aliasHosts: "app-alt.cognidao.org",
  aliasLabel: "alt",
});

const PRIMARY = "app.cognidao.org";
const ALIAS = "app-alt.cognidao.org";

function decide(
  country: string | null,
  routeKind: GeoRouteKind,
  options: {
    readonly siteHost?: string;
    readonly method?: string;
    readonly policy?: GeoPolicyConfig;
    readonly redirectEnabled?: boolean;
    readonly pairs?: ReturnType<typeof createAliasHostPairs>;
    readonly countryTier?: "internal" | "lookup_unavailable";
  } = {},
) {
  return evaluateGeoAccess({
    siteHost: options.siteHost ?? PRIMARY,
    aliasHostPairs: options.pairs ?? TEST_PAIRS,
    country,
    countryTier: options.countryTier,
    policy: options.policy ?? TEST_POLICY,
    routeKind,
    method: options.method,
    redirectEnabled: options.redirectEnabled,
  });
}

describe("classifyCountryCode", () => {
  it("applies blocked > redirect > restricted > allowed precedence and handles missing/invalid codes", () => {
    const overlap: GeoPolicyConfig = {
      blockedCountries: ["QQ"],
      redirectCountries: ["QQ", "AA"],
      restrictedCountries: new Set(["AA", "ZZ"]),
      redirectRules: [{ countries: ["RR"] }],
    };
    expect(classifyCountryCode("QQ", overlap)).toBe("blocked");
    expect(classifyCountryCode("aa", overlap)).toBe("redirect");
    expect(classifyCountryCode("RR", overlap)).toBe("redirect");
    expect(classifyCountryCode("ZZ", overlap)).toBe("restricted");
    expect(classifyCountryCode("DE", overlap)).toBe("allowed");
    expect(classifyCountryCode(null, overlap)).toBe("internal");
    expect(classifyCountryCode("not-a-code", overlap, "lookup_unavailable")).toBe(
      "lookup_unavailable",
    );
  });
});

describe("classifyDefaultGeoRoute", () => {
  it("marks infra paths, splits /api by bearer and method, and treats the rest as pages", () => {
    const c = (pathname: string, method = "GET", hasAgentBearerSyntax = false) =>
      classifyDefaultGeoRoute({ pathname, method, hasAgentBearerSyntax });
    for (const p of ["/livez", "/readyz", "/version", "/api/metrics", "/api/v1/deploy/qualification"]) {
      expect(c(p, "POST")).toBe("infra");
    }
    expect(c("/api/v1/public/thing")).toBe("read");
    expect(c("/api/v1/public/thing", "POST")).toBe("write");
    expect(c("/api/v1/agent/register", "POST")).toBe("write");
    expect(c("/api/v1/work/items", "patch")).toBe("write");
    expect(c("/api/v1/work/items", "OPTIONS")).toBe("read");
    expect(c("/api/v1/work/items", "POST", true)).toBe("api");
    expect(c("/chat")).toBe("page");
    expect(c("/")).toBe("page");
  });
});

describe("evaluateGeoAccess default matrix", () => {
  it("bypasses infra completely with countMetric false, even for blocked visitors", () => {
    expect(decide("QQ", "infra", { method: "POST" })).toMatchObject({
      status: 200,
      action: "pass",
      alignment: "internal_or_unknown",
      countMetric: false,
    });
  });

  it("blocks every non-infra kind for blocked countries", () => {
    for (const kind of ["page", "read", "write", "api"] as const) {
      expect(decide("QQ", kind)).toMatchObject({ status: 451, action: "block_451", countryTier: "blocked" });
    }
  });

  it("serves restricted visitors reads and pages but refuses writes and unsafe api calls", () => {
    expect(decide("ZZ", "page").status).toBe(200);
    expect(decide("ZZ", "read").status).toBe(200);
    expect(decide("ZZ", "write", { method: "POST" }).status).toBe(451);
    expect(decide("ZZ", "api", { method: "GET" }).status).toBe(200);
    expect(decide("ZZ", "api", { method: "DELETE" }).status).toBe(451);
  });

  it("fails closed on writes when the country is unknown, but passes internal callers", () => {
    const unknown = { countryTier: "lookup_unavailable" as const };
    expect(decide(null, "page", unknown)).toMatchObject({ status: 200, alignment: "internal_or_unknown" });
    expect(decide(null, "write", { ...unknown, method: "POST" }).status).toBe(451);
    expect(decide(null, "api", { ...unknown, method: "POST" }).status).toBe(451);
    expect(decide(null, "write", { countryTier: "internal", method: "POST" })).toMatchObject({
      status: 200,
      alignment: "internal_or_unknown",
    });
  });

  it("451 beats 307: a redirect-tier write on the wrong host is refused even with redirects enabled", () => {
    expect(decide("AA", "write", { method: "POST", redirectEnabled: true })).toMatchObject({
      status: 451,
      action: "block_451",
      alignment: "misaligned_blocked",
      effectiveJurisdiction: "alias",
    });
    // Opt-out serves the write with header fallback.
    expect(
      decide("AA", "write", {
        method: "POST",
        policy: { ...TEST_POLICY, blockMisalignedWrites: false },
      }),
    ).toMatchObject({ status: 200, alignment: "misaligned_served", action: "header_alias_fallback" });
    // Aligned write on the alias host passes.
    expect(decide("AA", "write", { method: "POST", siteHost: ALIAS })).toMatchObject({
      status: 200,
      alignment: "aligned",
      siteRole: "alias",
      siteJurisdiction: "alias",
    });
  });

  it("redirects misaligned pages on GET/HEAD when enabled, else serves with header fallback", () => {
    expect(decide("AA", "page", { redirectEnabled: true })).toMatchObject({
      status: 307,
      action: "redirect_alias",
      redirectHost: ALIAS,
    });
    expect(decide("DE", "page", { redirectEnabled: true, siteHost: ALIAS, method: "HEAD" })).toMatchObject({
      status: 307,
      action: "redirect_primary",
      redirectHost: PRIMARY,
      effectiveJurisdiction: "primary",
    });
    expect(decide("AA", "page", { redirectEnabled: true, method: "POST" })).toMatchObject({
      status: 200,
      alignment: "misaligned_served",
    });
    expect(decide("AA", "page")).toMatchObject({
      status: 200,
      alignment: "misaligned_served",
      action: "header_alias_fallback",
    });
    expect(decide("AA", "read", { redirectEnabled: true })).toMatchObject({
      status: 200,
      alignment: "misaligned_served",
    });
  });

  it("keeps api traffic host-agnostic for redirect-tier visitors", () => {
    expect(decide("AA", "api", { method: "POST", redirectEnabled: true })).toMatchObject({
      status: 200,
      alignment: "internal_or_unknown",
      effectiveJurisdiction: "alias",
    });
  });

  it("routes two redirect rules to two aliases, sends a rule-B visitor on alias A straight to B, and never redirects an unresolved rule", () => {
    const policy: GeoPolicyConfig = {
      redirectRules: [
        { countries: ["US"], aliasSuffix: "aa", jurisdiction: "region-a" },
        { countries: ["DE"], aliasSuffix: "bb", jurisdiction: "region-b" },
        { countries: ["JP"], aliasSuffix: "zz" },
      ],
      primaryJurisdiction: "home",
      redirectEnabled: true,
    };
    const pairs = createAliasHostPairs({
      baseUrl: "https://app-test.cognidao.org",
      aliasHosts: "app-aa-test.cognidao.org, app-bb-test.cognidao.org",
      redirectRules: policy.redirectRules,
    });
    const run = (country: string, siteHost: string, method = "GET") =>
      decide(country, "page", { policy, pairs, siteHost, method });

    expect(run("US", "app-test.cognidao.org")).toMatchObject({
      status: 307,
      redirectHost: "app-aa-test.cognidao.org",
      effectiveJurisdiction: "region-a",
      siteJurisdiction: "home",
    });
    expect(run("DE", "app-test.cognidao.org").redirectHost).toBe("app-bb-test.cognidao.org");
    expect(run("DE", "app-aa-test.cognidao.org")).toMatchObject({
      status: 307,
      action: "redirect_alias",
      redirectHost: "app-bb-test.cognidao.org",
      siteRole: "alias",
      siteJurisdiction: "region-a",
    });
    expect(run("US", "app-aa-test.cognidao.org")).toMatchObject({ status: 200, alignment: "aligned" });
    expect(run("FR", "app-bb-test.cognidao.org")).toMatchObject({
      status: 307,
      action: "redirect_primary",
      redirectHost: "app-test.cognidao.org",
    });
    expect(run("JP", "app-test.cognidao.org")).toMatchObject({
      status: 200,
      alignment: "misaligned_served",
      redirectHost: null,
    });
    expect(decide("JP", "write", { policy, pairs, method: "POST", siteHost: "app-test.cognidao.org" }).status).toBe(451);
  });

  it("never redirects to a host outside the closed pair set", () => {
    const forgedPairs = { ...TEST_PAIRS, aliasToPrimary: {}, defaultAliasHost: "evil.example.org" };
    expect(decide("AA", "page", { redirectEnabled: true, pairs: forgedPairs })).toMatchObject({
      status: 200,
      redirectHost: null,
    });
  });
});

describe("stripGeoHeaders & buildSanitizedGeoHeaders", () => {
  it("strips spoofed headers using default prefix without mutating input", () => {
    const incoming = new Headers({
      [`${DEFAULT_GEO_HEADER_PREFIX}visitor-country`]: "BB",
      [`${DEFAULT_GEO_HEADER_PREFIX}evil`]: "1",
      authorization: "Bearer test",
    });
    const stripped = stripGeoHeaders(incoming);
    expect(stripped.get(`${DEFAULT_GEO_HEADER_PREFIX}visitor-country`)).toBeNull();
    expect(stripped.get(`${DEFAULT_GEO_HEADER_PREFIX}evil`)).toBeNull();
    expect(stripped.get("authorization")).toBe("Bearer test");
    expect(incoming.get(`${DEFAULT_GEO_HEADER_PREFIX}evil`)).toBe("1");
  });

  it("supports custom headerPrefix and headerOverrides", () => {
    const decision = decide("AA", "read");
    const incoming = new Headers({
      "x-custom-visitor-country": "BB",
      "x-custom-geo-alignment": "aligned",
    });
    const headers = buildSanitizedGeoHeaders(incoming, decision, "AA", {
      headerPrefix: "x-custom-",
      headerOverrides: { alignment: "x-custom-geo-alignment" },
    });
    expect(headers.get("x-custom-site-jurisdiction")).toBe("primary");
    expect(headers.get("x-custom-effective-jurisdiction")).toBe("alias");
    expect(headers.get("x-custom-visitor-country")).toBe("AA");
    expect(headers.get("x-custom-country-tier")).toBe("redirect");
    expect(headers.get("x-custom-geo-alignment")).toBe("misaligned_served");
  });
});

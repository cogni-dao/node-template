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
  stripGeoHeaders,
} from "../src/index";

const TEST_POLICY: GeoPolicyConfig = {
  fullBlockCountries: ["QQ"],
  closeOnlyCountries: ["ZZ"],
  aliasTargetCountries: ["AA"],
  frontendOnlyCountries: ["FF"],
  aliasLabel: "alt",
  primaryJurisdiction: "primary",
  aliasJurisdiction: "alias",
};

const TEST_PAIRS = createAliasHostPairs({
  baseUrl: "https://app.cognidao.org",
  aliasHosts: "app-alt.cognidao.org",
  aliasLabel: "alt",
});

describe("classifyCountryCode", () => {
  it("applies exact precedence and handles missing/invalid codes", () => {
    expect(classifyCountryCode("qq", TEST_POLICY)).toBe("restricted_full");
    expect(classifyCountryCode("aa", TEST_POLICY)).toBe("alias_target");
    expect(classifyCountryCode("zz", TEST_POLICY)).toBe("restricted_close_only");
    expect(classifyCountryCode("ff", TEST_POLICY)).toBe("frontend_only");
    expect(classifyCountryCode("bb", TEST_POLICY)).toBe("allowed");
    expect(classifyCountryCode(null, TEST_POLICY)).toBe("internal");
    expect(classifyCountryCode(null, TEST_POLICY, "lookup_unavailable")).toBe("lookup_unavailable");
    expect(classifyCountryCode("bad", TEST_POLICY, "lookup_unavailable")).toBe("lookup_unavailable");
  });
});

describe("classifyDefaultGeoRoute", () => {
  it("marks infra including deploy qualification and separates public/agent/session/page", () => {
    expect(
      classifyDefaultGeoRoute({ pathname: "/readyz", method: "GET", hasAgentBearerSyntax: false }),
    ).toBe("infra");
    expect(
      classifyDefaultGeoRoute({
        pathname: "/api/v1/deploy/qualification",
        method: "POST",
        hasAgentBearerSyntax: false,
      }),
    ).toBe("infra");
    expect(
      classifyDefaultGeoRoute({
        pathname: "/api/v1/public/health",
        method: "GET",
        hasAgentBearerSyntax: false,
      }),
    ).toBe("public_api");
    expect(
      classifyDefaultGeoRoute({
        pathname: "/api/v1/work/items",
        method: "GET",
        hasAgentBearerSyntax: true,
      }),
    ).toBe("agent_api");
    expect(
      classifyDefaultGeoRoute({
        pathname: "/api/v1/work/items",
        method: "GET",
        hasAgentBearerSyntax: false,
      }),
    ).toBe("session_api");
    expect(
      classifyDefaultGeoRoute({ pathname: "/chat", method: "GET", hasAgentBearerSyntax: false }),
    ).toBe("page_read");
  });
});

describe("evaluateGeoAccess", () => {
  it("451 beats 307 on open_write even when redirectEnabled is true", () => {
    for (const country of ["QQ", "AA", "ZZ"]) {
      const decision = evaluateGeoAccess({
        siteHost: "app.cognidao.org",
        aliasHostPairs: TEST_PAIRS,
        country,
        policy: TEST_POLICY,
        routeClass: "open_write",
        redirectEnabled: true,
      });
      expect(decision.status).toBe(451);
      expect(decision.action).toBe("block_451");
      expect(decision.redirectHost).toBeNull();
    }
    const unavailable = evaluateGeoAccess({
      siteHost: "app.cognidao.org",
      aliasHostPairs: TEST_PAIRS,
      countryClass: "lookup_unavailable",
      policy: TEST_POLICY,
      routeClass: "open_write",
      redirectEnabled: true,
    });
    expect(unavailable.status).toBe(451);
  });

  it("keeps exit_write unwind-safe for close-only and alias_target while blocking restricted_full", () => {
    expect(
      evaluateGeoAccess({
        siteHost: "app.cognidao.org",
        aliasHostPairs: TEST_PAIRS,
        country: "ZZ",
        policy: TEST_POLICY,
        routeClass: "exit_write",
      }).status,
    ).toBe(200);
    expect(
      evaluateGeoAccess({
        siteHost: "app.cognidao.org",
        aliasHostPairs: TEST_PAIRS,
        country: "AA",
        policy: TEST_POLICY,
        routeClass: "exit_write",
      }).status,
    ).toBe(200);
    expect(
      evaluateGeoAccess({
        siteHost: "app.cognidao.org",
        aliasHostPairs: TEST_PAIRS,
        country: "QQ",
        policy: TEST_POLICY,
        routeClass: "exit_write",
      }).status,
    ).toBe(451);
  });

  it("bypasses infra routes completely with countMetric false", () => {
    const decision = evaluateGeoAccess({
      siteHost: "app.cognidao.org",
      aliasHostPairs: TEST_PAIRS,
      country: "QQ",
      policy: TEST_POLICY,
      routeClass: "infra",
      redirectEnabled: true,
    });
    expect(decision.status).toBe(200);
    expect(decision.action).toBe("pass");
    expect(decision.countMetric).toBe(false);
  });

  it("redirects misaligned page_read when paired and enabled, else falls back to header mode", () => {
    const toAlias = evaluateGeoAccess({
      siteHost: "app.cognidao.org",
      aliasHostPairs: TEST_PAIRS,
      country: "AA",
      policy: TEST_POLICY,
      routeClass: "page_read",
      redirectEnabled: true,
    });
    expect(toAlias.status).toBe(307);
    expect(toAlias.action).toBe("redirect_alias");
    expect(toAlias.redirectHost).toBe("app-alt.cognidao.org");

    const toPrimary = evaluateGeoAccess({
      siteHost: "app-alt.cognidao.org",
      aliasHostPairs: TEST_PAIRS,
      country: "BB",
      policy: TEST_POLICY,
      routeClass: "page_read",
      redirectEnabled: true,
    });
    expect(toPrimary.status).toBe(307);
    expect(toPrimary.action).toBe("redirect_primary");
    expect(toPrimary.redirectHost).toBe("app.cognidao.org");

    const spoofedHost = evaluateGeoAccess({
      siteHost: "evil.org",
      aliasHostPairs: TEST_PAIRS,
      country: "AA",
      policy: TEST_POLICY,
      routeClass: "page_read",
      redirectEnabled: true,
    });
    expect(spoofedHost.status).toBe(200);
    expect(spoofedHost.action).toBe("header_alias_fallback");
    expect(spoofedHost.redirectHost).toBeNull();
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
    const decision = evaluateGeoAccess({
      siteHost: "app.cognidao.org",
      aliasHostPairs: TEST_PAIRS,
      country: "AA",
      policy: TEST_POLICY,
      routeClass: "public_api",
    });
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
    expect(headers.get("x-custom-country-class")).toBe("alias_target");
    expect(headers.get("x-custom-geo-alignment")).toBe("misaligned_served");
  });
});

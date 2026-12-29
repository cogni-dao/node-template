// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type {
  GeoCustomPolicyEvaluator,
  GeoCustomPolicyInput,
  GeoPerimeterEvent,
  GeoPolicyConfig,
} from "../src/index";
import {
  CLOUDFLARE_CIDRS_VERIFIED_AT,
  CLOUDFLARE_IPV4_CIDRS,
  CLOUDFLARE_IPV6_CIDRS,
  createNextGeoProxyHelper,
  createTrustedProxyMatcher,
  createVisitorGeoResolver,
  extractClientIpWithTrust,
  extractPublicClientIp,
  ipv6Prefix64,
  isCloudflarePeerIp,
  isPublicIp,
  normalizeIp,
  parseCfCountryHeader,
  runGeoIpSelfTest,
} from "../src/server";

const TEST_POLICY: GeoPolicyConfig = {
  blockedCountries: ["QQ"],
  restrictedCountries: ["ZZ"],
  redirectCountries: ["AA"],
  aliasLabel: "alt",
};

describe("Cloudflare CIDR verification & IP normalization", () => {
  it("records live verification date and non-empty IPv4/IPv6 CIDR tables", () => {
    expect(CLOUDFLARE_CIDRS_VERIFIED_AT).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(CLOUDFLARE_IPV4_CIDRS.length).toBeGreaterThanOrEqual(15);
    expect(CLOUDFLARE_IPV6_CIDRS.length).toBeGreaterThanOrEqual(7);
  });

  it("unwraps dotted, non-canonical, and hex IPv4-mapped IPv6 literals", () => {
    expect(normalizeIp("::ffff:172.64.1.1")).toBe("172.64.1.1");
    expect(normalizeIp("0:0::ffff:10.0.0.1")).toBe("10.0.0.1");
    expect(normalizeIp("::ffff:ac40:0101")).toBe("172.64.1.1");
    expect(normalizeIp("[2606:4700::1]")).toBe("2606:4700::1");
    expect(isCloudflarePeerIp("::ffff:172.64.1.1")).toBe(true);
    expect(isCloudflarePeerIp("0:0:0:0:0:ffff:172.64.1.1")).toBe(true);
    expect(isCloudflarePeerIp("::ffff:ac40:0101")).toBe(true);
    expect(isCloudflarePeerIp("2606:4700::1")).toBe(true);
    expect(isCloudflarePeerIp("2606:4700::172.64.1.1")).toBe(true);
    expect(isCloudflarePeerIp("198.51.100.10")).toBe(false);
  });

  it("skips private, loopback, unspecified, IPv4-compatible, CGNAT, link-local, and ULA addresses", () => {
    for (const addr of [
      "10.0.0.1",
      "127.0.0.1",
      "100.64.0.1",
      "169.254.1.1",
      "172.16.0.1",
      "192.168.1.1",
      "::",
      "::0",
      "0::0",
      "::1",
      "0::1",
      "0:0:0:0:0:0:0:1",
      "::10.0.0.1",
      "::127.0.0.1",
      "fd00::1",
      "fc00::1",
      "fe80::1",
      "febf::1",
      "ff02::1",
    ]) {
      expect(isPublicIp(addr), addr).toBeNull();
    }
    expect(isPublicIp("203.0.113.5")).toBe("203.0.113.5");
    expect(isPublicIp("fe8::1")).toBe("fe8::1");
    expect(isPublicIp("fe8::1.2.3.4")).toBe("fe8::1.2.3.4");
    expect(isPublicIp("2606:4700::8.8.8.8")).toBe("2606:4700::8.8.8.8");
  });

  it("scans x-forwarded-for right-to-left skipping private hops and caps at 64 hops", () => {
    const headers = new Headers({
      "x-forwarded-for": "198.51.100.1, 203.0.113.9, 10.0.0.2, 100.64.1.1, 127.0.0.1",
    });
    expect(extractPublicClientIp(headers)).toBe("203.0.113.9");
    expect(
      extractPublicClientIp(
        new Headers({ "x-forwarded-for": `203.0.113.9, ${Array(63).fill("10.0.0.1").join(",")}` }),
      ),
    ).toBe("203.0.113.9");
    expect(
      extractPublicClientIp(
        new Headers({ "x-forwarded-for": `203.0.113.9, ${Array(64).fill("10.0.0.1").join(",")}` }),
      ),
    ).toBeNull();
  });

  it("trusts cf-connecting-ip only when all present public peer headers match CF CIDRs", () => {
    const verified = new Headers({
      "x-real-ip": "172.64.1.1",
      "cf-connecting-ip": "203.0.113.42",
    });
    expect(extractPublicClientIp(verified)).toBe("203.0.113.42");
    expect(extractPublicClientIp(verified, { trustCloudflareHeaders: false })).toBe("172.64.1.1");

    const spoofed = new Headers({
      "x-real-ip": "198.51.100.7",
      "cf-connecting-ip": "203.0.113.42",
    });
    expect(extractPublicClientIp(spoofed)).toBe("198.51.100.7");

    // Anti-masking: forged CF IP in x-real-ip cannot mask non-CF peer in x-forwarded-for.
    const mixed = new Headers({
      "x-real-ip": "172.64.1.1",
      "x-forwarded-for": "198.51.100.8",
      "cf-connecting-ip": "203.0.113.42",
    });
    expect(extractPublicClientIp(mixed)).toBe("198.51.100.8");

    // Missing public peer header fails closed even when cf-connecting-ip is present.
    const noPeer = new Headers({
      "cf-connecting-ip": "203.0.113.42",
      "cf-ipcountry": "AA",
    });
    expect(extractPublicClientIp(noPeer)).toBeNull();
  });

  it("documents the PEER_HEADERS_FROM_EDGE premise: a lone Cloudflare-range x-real-ip is trusted as the edge", () => {
    // The gate cannot tell a forged x-real-ip from an edge-written one; the ingress must overwrite it.
    const forged = new Headers({
      "x-real-ip": "172.64.1.1",
      "cf-connecting-ip": "203.0.113.42",
      "cf-ipcountry": "AA",
    });
    expect(extractClientIpWithTrust(forged)).toEqual({ ip: "203.0.113.42", isCfPeer: true });
  });

  it("replaces the Cloudflare default with trustedProxyCidrs and rejects malformed CIDRs at construction", () => {
    const cidrs = ["198.51.100.0/24", "2001:db8:abcd::/48"];
    const viaCustomEdge = new Headers({
      "x-real-ip": "198.51.100.7",
      "cf-connecting-ip": "203.0.113.42",
    });
    expect(extractClientIpWithTrust(viaCustomEdge, { trustedProxyCidrs: cidrs })).toEqual({
      ip: "203.0.113.42",
      isCfPeer: true,
    });
    expect(extractClientIpWithTrust(viaCustomEdge)).toEqual({ ip: "198.51.100.7", isCfPeer: false });
    // A real Cloudflare peer is no longer trusted once the list is replaced.
    const viaCloudflare = new Headers({ "x-real-ip": "172.64.1.1", "cf-connecting-ip": "203.0.113.42" });
    expect(extractClientIpWithTrust(viaCloudflare, { trustedProxyCidrs: cidrs }).isCfPeer).toBe(false);

    const match = createTrustedProxyMatcher(cidrs);
    expect(match("2001:db8:abcd:1::5")).toBe(true);
    expect(match("[2001:db8:abce::1]")).toBe(false);
    expect(match("::ffff:198.51.100.200")).toBe(true);
    for (const bad of ["198.51.100.0", "198.51.100.0/33", "2001:db8::/129", "nope/8", "10.0.0.0/-1"]) {
      expect(() => createTrustedProxyMatcher([bad]), bad).toThrow(`invalid_trusted_proxy_cidr:${bad}`);
    }
  });

  it("verifies a private-range trusted proxy instead of treating its visitors as internal", () => {
    const cidrs = ["10.0.0.0/8"];
    const viaPrivateEdge = new Headers({
      "x-real-ip": "10.1.2.3",
      "x-forwarded-for": "203.0.113.50, 10.1.2.3",
      "cf-connecting-ip": "203.0.113.50",
    });
    expect(extractClientIpWithTrust(viaPrivateEdge, { trustedProxyCidrs: cidrs })).toEqual({
      ip: "203.0.113.50",
      isCfPeer: true,
    });
    // Without the override a private peer is still not a trusted edge.
    expect(extractClientIpWithTrust(new Headers({ "x-real-ip": "10.1.2.3", "cf-connecting-ip": "203.0.113.50" }))).toEqual({
      ip: null,
      isCfPeer: false,
    });
    const resolver = createVisitorGeoResolver({ policy: { ...TEST_POLICY, trustedProxyCidrs: cidrs } });
    expect(resolver.resolve(new Headers({ "x-real-ip": "10.1.2.3", "cf-ipcountry": "ZZ" }))).toMatchObject({
      country: "ZZ",
      countryTier: "restricted",
      source: "cf_header",
    });
  });

  it("keys IPv6 by /64 prefix and IPv4 as-is via ipv6Prefix64", () => {
    expect(ipv6Prefix64("203.0.113.7")).toBe("203.0.113.7");
    expect(ipv6Prefix64("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(ipv6Prefix64("2001:0db8:0001:0002::1")).toBe("2001:db8:1:2::/64");
    expect(ipv6Prefix64("2001:DB8::1")).toBe("2001:db8:0:0::/64");
    expect(ipv6Prefix64("fe80::1%eth0")).toBeNull();
    expect(ipv6Prefix64("1:2:3")).toBeNull();
    expect(ipv6Prefix64(null)).toBeNull();
  });
});

describe("createVisitorGeoResolver without GeoIP (default)", () => {
  const resolver = createVisitorGeoResolver({ policy: TEST_POLICY });

  it("resolves a verified Cloudflare peer from cf-ipcountry with no lookup and no self-test", () => {
    expect(
      resolver.resolve(
        new Headers({ "x-real-ip": "172.64.1.1", "cf-connecting-ip": "203.0.113.10", "cf-ipcountry": "aa" }),
      ),
    ).toEqual({
      country: "AA",
      countryTier: "redirect",
      source: "cf_header",
      mismatch: false,
      geoipCountry: null,
      cfCountry: "AA",
    });
    expect(resolver.runSelfTest()).toBeNull();
  });

  it("ignores cf-ipcountry from a non-trusted public peer and fails closed to lookup_unavailable", () => {
    expect(
      resolver.resolve(
        new Headers({ "x-real-ip": "198.51.100.7", "cf-connecting-ip": "203.0.113.10", "cf-ipcountry": "DE" }),
      ),
    ).toMatchObject({ country: null, countryTier: "lookup_unavailable", source: "none", cfCountry: null });
  });

  it("returns internal with no public peer header and lookup_unavailable for a verified peer without a country", () => {
    expect(resolver.resolve(new Headers({ "x-real-ip": "10.0.0.4", "cf-ipcountry": "DE" }))).toMatchObject({
      countryTier: "internal",
    });
    expect(resolver.resolve(new Headers({ "x-real-ip": "172.64.1.1", "cf-ipcountry": "XX" }))).toMatchObject({
      countryTier: "lookup_unavailable",
    });
  });

  it("honours trustedProxyCidrs from the policy", () => {
    const custom = createVisitorGeoResolver({
      policy: { ...TEST_POLICY, trustedProxyCidrs: ["198.51.100.0/24"] },
    });
    expect(
      custom.resolve(new Headers({ "x-real-ip": "198.51.100.7", "cf-ipcountry": "QQ" })),
    ).toMatchObject({ country: "QQ", countryTier: "blocked", source: "cf_header" });
    expect(() => createVisitorGeoResolver({ trustedProxyCidrs: ["bogus"] })).toThrow(TypeError);
  });
});

describe("createVisitorGeoResolver with an injected lookup", () => {
  it("enforces NO_CF_EDGE_FALLBACK when verified CF peer lacks public cf-connecting-ip", () => {
    const resolver = createVisitorGeoResolver({ policy: TEST_POLICY, lookupCountry: () => "BB" });
    const withoutCfCountry = resolver.resolve(new Headers({ "x-real-ip": "172.64.1.1" }));
    expect(withoutCfCountry.countryTier).toBe("lookup_unavailable");
    expect(withoutCfCountry.country).toBeNull();

    const withCfCountry = resolver.resolve(
      new Headers({ "x-real-ip": "172.64.1.1", "cf-connecting-ip": "10.0.0.1", "cf-ipcountry": "AA" }),
    );
    expect(withCfCountry.country).toBe("AA");
    expect(withCfCountry.source).toBe("cf_header");
  });

  it("ignores Cloudflare sentinel country codes XX and T1", () => {
    expect(parseCfCountryHeader("XX")).toBeNull();
    expect(parseCfCountryHeader("T1")).toBeNull();
    expect(parseCfCountryHeader("aa")).toBe("AA");
  });

  it("fails closed on a blocked header country conflict and prefers GeoIP otherwise", () => {
    const resolver = createVisitorGeoResolver({ policy: TEST_POLICY, lookupCountry: () => "BB" });
    const blockedConflict = resolver.resolve(
      new Headers({ "x-real-ip": "172.64.1.1", "cf-connecting-ip": "203.0.113.10", "cf-ipcountry": "QQ" }),
    );
    expect(blockedConflict).toMatchObject({ country: "QQ", countryTier: "blocked", mismatch: true });

    const otherConflict = resolver.resolve(
      new Headers({ "x-real-ip": "172.64.1.1", "cf-connecting-ip": "203.0.113.10", "cf-ipcountry": "ZZ" }),
    );
    expect(otherConflict).toMatchObject({ country: "BB", source: "geoip_cf_conflict", mismatch: true });

    // A non-trusted peer is geolocated by its own IP when a lookup exists.
    expect(resolver.resolve(new Headers({ "x-real-ip": "198.51.100.7" }))).toMatchObject({
      country: "BB",
      source: "geoip",
    });
  });

  it("runs injectable self-tests, caching per lookup function and never throwing", () => {
    expect(runGeoIpSelfTest(() => "US")).toEqual({ ok: true, sampleCountry: "US" });
    expect(runGeoIpSelfTest(() => "CA")).toEqual({
      ok: false,
      sampleCountry: "CA",
      error: "unexpected_sample_country",
    });
    expect(
      runGeoIpSelfTest(() => {
        throw new TypeError("boom");
      }),
    ).toEqual({ ok: false, sampleCountry: null, error: "TypeError" });
    let calls = 0;
    const counted = () => {
      calls += 1;
      return "US";
    };
    runGeoIpSelfTest(counted);
    runGeoIpSelfTest(counted);
    expect(calls).toBe(1);
    expect(createVisitorGeoResolver({ lookupCountry: counted }).runSelfTest()).toEqual({
      ok: true,
      sampleCountry: "US",
    });
  });
});

const CF_US = { "x-real-ip": "172.64.1.1", "cf-connecting-ip": "203.0.113.2", "cf-ipcountry": "AA" };

describe("createNextGeoProxyHelper", () => {
  it("handles 451, sanitized 307, infra bypass, and zero raw IP events without any lookup", () => {
    const events: GeoPerimeterEvent[] = [];
    const helper = createNextGeoProxyHelper({
      policy: { ...TEST_POLICY, redirectEnabled: true },
      baseUrl: "https://app.cognidao.org",
      aliasHosts: "app-alt.cognidao.org",
      onEvent: (ev) => {
        events.push(ev);
      },
    });

    const infra = helper.evaluate({
      method: "GET",
      pathname: "/readyz",
      host: "app.cognidao.org",
      headers: new Headers({ ...CF_US, "x-cogni-geo-visitor-country": "BB" }),
    });
    expect(infra.action).toBe("pass");
    if (infra.action === "pass") {
      expect(infra.requestHeaders.get("x-cogni-geo-visitor-country")).toBeNull();
    }
    expect(events).toHaveLength(0);

    const blocked = helper.evaluate({
      method: "POST",
      pathname: "/api/v1/things",
      host: "app.cognidao.org",
      headers: new Headers(CF_US),
    });
    expect(blocked.action).toBe("block_451");
    if (blocked.action === "block_451") {
      expect(blocked.body).toEqual({
        error: "region_restricted",
        country: "AA",
        tier: "redirect",
        siteJurisdiction: "primary",
      });
    }

    const redirect = helper.evaluate({
      method: "GET",
      pathname: "//evil.org/phish",
      search: "?ok=1",
      host: "app.cognidao.org",
      headers: new Headers(CF_US),
    });
    expect(redirect.action).toBe("redirect_307");
    if (redirect.action === "redirect_307") {
      expect(redirect.location).toBe("https://app-alt.cognidao.org/?ok=1");
    }

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("203.0.113.2");
    expect(serialized).not.toContain("172.64.1.1");
    expect(events.some((ev) => ev.event === "geo.perimeter.self_test")).toBe(false);
    expect(events.filter((ev) => ev.event === "geo.perimeter.access")).toHaveLength(2);
  });

  it("emits a self-test once when a lookup is configured", () => {
    const events: GeoPerimeterEvent[] = [];
    const helper = createNextGeoProxyHelper({
      policy: TEST_POLICY,
      lookupCountry: () => "US",
      onEvent: (ev) => {
        events.push(ev);
      },
    });
    for (let i = 0; i < 3; i += 1) {
      helper.evaluate({ method: "GET", pathname: "/", host: "localhost", headers: new Headers() });
    }
    expect(events.filter((ev) => ev.event === "geo.perimeter.self_test")).toEqual([
      { event: "geo.perimeter.self_test", ok: true, sampleCountry: "US" },
    ]);
  });

  it("redirects on HEAD, refuses redirect on POST, omits access event when aligned, and guards throwing onEvent", () => {
    const helper = createNextGeoProxyHelper({
      policy: { ...TEST_POLICY, redirectEnabled: true },
      baseUrl: "https://app.cognidao.org",
      aliasHosts: "app-alt.cognidao.org",
    });
    const req = (method: string, headers: Record<string, string> = CF_US) => ({
      method,
      pathname: "/docs",
      host: "app.cognidao.org",
      headers: new Headers(headers),
    });
    expect(helper.evaluate(req("HEAD")).action).toBe("redirect_307");
    expect(helper.evaluate(req("POST")).action).toBe("pass");

    const alignedEvents: GeoPerimeterEvent[] = [];
    const alignedHelper = createNextGeoProxyHelper({
      policy: { ...TEST_POLICY, redirectEnabled: true },
      baseUrl: "https://app.cognidao.org",
      aliasHosts: "app-alt.cognidao.org",
      onEvent: (ev) => {
        alignedEvents.push(ev);
      },
    });
    expect(alignedHelper.evaluate(req("GET", { ...CF_US, "cf-ipcountry": "BB" })).action).toBe("pass");
    expect(alignedEvents).toHaveLength(0);

    const throwingHelper = createNextGeoProxyHelper({
      policy: TEST_POLICY,
      onEvent: () => {
        throw new Error("logger down");
      },
    });
    expect(
      throwingHelper.evaluate({
        method: "GET",
        pathname: "/",
        host: "localhost",
        headers: new Headers({ ...CF_US, "x-forwarded-host": "evil.org" }),
      }).action,
    ).toBe("pass");
  });

  it("lets evaluateCustomPolicy replace the default decision but never on infra, and keeps redirects closed", () => {
    const inputs: GeoCustomPolicyInput[] = [];
    const evaluateCustomPolicy: GeoCustomPolicyEvaluator = (input) => {
      inputs.push(input);
      if (input.pathname === "/api/v1/exit" && input.defaultDecision.status === 451) {
        return { ...input.defaultDecision, status: 200, action: "pass", alignment: "misaligned_served" };
      }
      if (input.pathname === "/evil") {
        return { ...input.defaultDecision, status: 307, action: "redirect_alias", redirectHost: "evil.org" };
      }
      if (input.pathname === "/blocked-page") {
        return { ...input.defaultDecision, status: 451, action: "block_451", alignment: "misaligned_blocked" };
      }
      return null;
    };
    const helper = createNextGeoProxyHelper({
      policy: { ...TEST_POLICY, redirectEnabled: true, evaluateCustomPolicy },
      baseUrl: "https://app.cognidao.org",
      aliasHosts: "app-alt.cognidao.org",
    });
    const run = (method: string, pathname: string, headers: Record<string, string> = CF_US) =>
      helper.evaluate({ method, pathname, host: "app.cognidao.org", headers: new Headers(headers) });

    // Default would 451 a misaligned write; the node-local rule lets this one through.
    expect(run("POST", "/api/v1/exit").action).toBe("pass");
    expect(run("POST", "/api/v1/other").action).toBe("block_451");
    // A custom block on an otherwise allowed page.
    expect(run("GET", "/blocked-page", { ...CF_US, "cf-ipcountry": "BB" }).action).toBe("block_451");
    // A custom redirect outside the closed host set falls back to the default decision (307 to the paired alias).
    const evil = run("GET", "/evil");
    expect(evil.action).toBe("redirect_307");
    if (evil.action === "redirect_307") expect(evil.location).toBe("https://app-alt.cognidao.org/evil");
    // Infra never reaches the evaluator.
    const before = inputs.length;
    expect(run("POST", "/readyz").action).toBe("pass");
    expect(inputs.length).toBe(before);
    expect(inputs[0]).toMatchObject({
      method: "POST",
      pathname: "/api/v1/exit",
      search: "",
      host: "app.cognidao.org",
      routeKind: "write",
      hasAgentBearerSyntax: false,
      visitor: { country: "AA", countryTier: "redirect", source: "cf_header" },
      hostPairs: { primaryHost: "app.cognidao.org", defaultAliasHost: "app-alt.cognidao.org" },
    });
    expect(inputs[0]?.headers.get("cf-ipcountry")).toBe("AA");

    const throwing = createNextGeoProxyHelper({
      policy: {
        ...TEST_POLICY,
        evaluateCustomPolicy: () => {
          throw new Error("rule bug");
        },
      },
    });
    expect(() =>
      throwing.evaluate({ method: "GET", pathname: "/", host: "localhost", headers: new Headers(CF_US) }),
    ).toThrow("rule bug");
    expect(
      throwing.evaluate({ method: "GET", pathname: "/livez", host: "localhost", headers: new Headers(CF_US) }).action,
    ).toBe("pass");
  });
});

describe("package boundaries", () => {
  it("keeps the root entry and every module free of static node builtin or geoip-country imports where required", () => {
    const rootSrc = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8");
    for (const rel of ["../src/index.ts", "../src/types.ts", "../src/hosts.ts", "../src/headers.ts", "../src/policy.ts"]) {
      const text = readFileSync(resolve(__dirname, rel), "utf8");
      expect(text, rel).not.toMatch(/(?:from|import|require)\s*\(?["'](?:node:|geoip-country)/);
    }
    expect(rootSrc).not.toMatch(/from\s+["']\.\/(?:server|cloudflare|geoip|visitor-geo|proxy-helper)["']/);
    for (const rel of ["../src/server.ts", "../src/geoip.ts", "../src/visitor-geo.ts", "../src/proxy-helper.ts", "../src/cloudflare.ts"]) {
      const text = readFileSync(resolve(__dirname, rel), "utf8");
      expect(text, rel).not.toMatch(/(?:from|import)\s*\(?["']geoip-country["']/);
    }
  });

  it("names no product-specific trading taxonomy or region labels in source, tests or docs", () => {
    // Built from parts so this file does not match itself.
    const banned = [
      ...[
        ["restricted", "full"],
        ["restricted", "close", "only"],
        ["frontend", "only"],
        ["open", "write"],
        ["exit", "write"],
        ["guarded", "write"],
        ["alias", "target"],
      ].map((parts) => parts.join("_")),
      ...[["close", "Only"], ["full", "Block"], ["frontend", "Only"], ["alias", "Target"]].map((parts) =>
        parts.join(""),
      ),
    ];
    const files = [
      ...readdirSync(resolve(__dirname, "../src")).map((f) => `../src/${f}`),
      ...readdirSync(resolve(__dirname, ".")).map((f) => `./${f}`),
      "../AGENTS.md",
    ];
    for (const rel of files) {
      const text = readFileSync(resolve(__dirname, rel), "utf8");
      for (const term of banned) {
        expect(text.includes(term), `${rel} contains ${term}`).toBe(false);
      }
    }
  });
});

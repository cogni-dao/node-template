// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { GeoPerimeterEvent, GeoPolicyConfig } from "../src/index";
import {
  _resetGeoIpSelfTestCacheForTest,
  CLOUDFLARE_CIDRS_VERIFIED_AT,
  CLOUDFLARE_IPV4_CIDRS,
  CLOUDFLARE_IPV6_CIDRS,
  createNextGeoProxyHelper,
  createVisitorGeoResolver,
  extractPublicClientIp,
  isCloudflarePeerIp,
  isPublicIp,
  normalizeIp,
  parseCfCountryHeader,
  runGeoIpSelfTest,
} from "../src/server";

const TEST_POLICY: GeoPolicyConfig = {
  fullBlockCountries: ["QQ"],
  closeOnlyCountries: ["ZZ"],
  aliasTargetCountries: ["AA"],
  aliasLabel: "alt",
  primaryJurisdiction: "primary",
  aliasJurisdiction: "alias",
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
});

describe("createVisitorGeoResolver & runGeoIpSelfTest", () => {
  beforeEach(() => {
    _resetGeoIpSelfTestCacheForTest();
  });

  it("enforces NO_CF_EDGE_FALLBACK when verified CF peer lacks public cf-connecting-ip", () => {
    const resolver = createVisitorGeoResolver({
      policy: TEST_POLICY,
      lookupCountry: () => "BB",
    });
    const withoutCfCountry = resolver.resolve(
      new Headers({ "x-real-ip": "172.64.1.1" }),
    );
    expect(withoutCfCountry.countryClass).toBe("lookup_unavailable");
    expect(withoutCfCountry.country).toBeNull();

    const withCfCountry = resolver.resolve(
      new Headers({
        "x-real-ip": "172.64.1.1",
        "cf-connecting-ip": "10.0.0.1",
        "cf-ipcountry": "AA",
      }),
    );
    expect(withCfCountry.country).toBe("AA");
    expect(withCfCountry.source).toBe("cf_header");
  });

  it("ignores Cloudflare sentinel country codes XX and T1", () => {
    expect(parseCfCountryHeader("XX")).toBeNull();
    expect(parseCfCountryHeader("T1")).toBeNull();
    expect(parseCfCountryHeader("aa")).toBe("AA");
  });

  it("fails closed on restricted_full conflict and prefers geoip otherwise", () => {
    const resolver = createVisitorGeoResolver({
      policy: TEST_POLICY,
      lookupCountry: () => "BB",
    });
    const fullBlockConflict = resolver.resolve(
      new Headers({
        "x-real-ip": "172.64.1.1",
        "cf-connecting-ip": "203.0.113.10",
        "cf-ipcountry": "QQ",
      }),
    );
    expect(fullBlockConflict.country).toBe("QQ");
    expect(fullBlockConflict.countryClass).toBe("restricted_full");
    expect(fullBlockConflict.mismatch).toBe(true);

    const nonFullConflict = resolver.resolve(
      new Headers({
        "x-real-ip": "172.64.1.1",
        "cf-connecting-ip": "203.0.113.10",
        "cf-ipcountry": "ZZ",
      }),
    );
    expect(nonFullConflict.country).toBe("BB");
    expect(nonFullConflict.source).toBe("geoip_cf_conflict");
    expect(nonFullConflict.mismatch).toBe(true);
  });

  it("passes injectable self-test failures cleanly and validates real geoip-country DB", () => {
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
    ).toEqual({
      ok: false,
      sampleCountry: null,
      error: "TypeError",
    });
    expect(runGeoIpSelfTest()).toEqual({ ok: true, sampleCountry: "US" });
  });
});

describe("createNextGeoProxyHelper", () => {
  it("handles 451, sanitized 307, infra bypass, and zero raw IP events", () => {
    const events: GeoPerimeterEvent[] = [];
    const helper = createNextGeoProxyHelper({
      policy: {
        ...TEST_POLICY,
        redirectEnabled: true,
        classifyRoute: ({ pathname }) => {
          if (pathname === "/readyz") return "infra";
          if (pathname === "/api/v1/open") return "open_write";
          return "page_read";
        },
      },
      baseUrl: "https://app.cognidao.org",
      aliasHosts: "app-alt.cognidao.org",
      lookupCountry: () => "AA",
      onEvent: (ev) => {
        events.push(ev);
      },
    });

    const infra = helper.evaluate({
      method: "GET",
      pathname: "/readyz",
      host: "app.cognidao.org",
      headers: new Headers({
        "x-real-ip": "198.51.100.2",
        "x-cogni-geo-visitor-country": "BB",
      }),
    });
    expect(infra.action).toBe("pass");
    if (infra.action === "pass") {
      expect(infra.requestHeaders.get("x-cogni-geo-visitor-country")).toBeNull();
    }
    expect(events).toHaveLength(0);

    const blocked = helper.evaluate({
      method: "POST",
      pathname: "/api/v1/open",
      host: "app.cognidao.org",
      headers: new Headers({ "x-real-ip": "198.51.100.2" }),
    });
    expect(blocked.action).toBe("block_451");
    expect(blocked.status).toBe(451);

    const redirect = helper.evaluate({
      method: "GET",
      pathname: "//evil.org/phish",
      search: "?ok=1",
      host: "app.cognidao.org",
      headers: new Headers({ "x-real-ip": "198.51.100.2" }),
    });
    expect(redirect.action).toBe("redirect_307");
    if (redirect.action === "redirect_307") {
      expect(redirect.location).toBe("https://app-alt.cognidao.org/?ok=1");
    }

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("198.51.100.2");
    expect(events.some((ev) => ev.event === "geo.perimeter.self_test")).toBe(true);
    expect(events.some((ev) => ev.event === "geo.perimeter.access")).toBe(true);
  });

  it("redirects on HEAD, refuses redirect on POST, omits access event when aligned, and guards throwing onEvent", () => {
    const events: GeoPerimeterEvent[] = [];
    const helper = createNextGeoProxyHelper({
      policy: { ...TEST_POLICY, redirectEnabled: true },
      baseUrl: "https://app.cognidao.org",
      aliasHosts: "app-alt.cognidao.org",
      lookupCountry: () => "AA",
      onEvent: (ev) => {
        events.push(ev);
      },
    });
    const headRedirect = helper.evaluate({
      method: "HEAD",
      pathname: "/docs",
      host: "app.cognidao.org",
      headers: new Headers({ "x-real-ip": "198.51.100.2" }),
    });
    expect(headRedirect.action).toBe("redirect_307");

    const postNoRedirect = helper.evaluate({
      method: "POST",
      pathname: "/docs",
      host: "app.cognidao.org",
      headers: new Headers({ "x-real-ip": "198.51.100.2" }),
    });
    expect(postNoRedirect.action).toBe("pass");

    const alignedEvents: GeoPerimeterEvent[] = [];
    const alignedHelper = createNextGeoProxyHelper({
      policy: { ...TEST_POLICY, redirectEnabled: true },
      baseUrl: "https://app.cognidao.org",
      aliasHosts: "app-alt.cognidao.org",
      lookupCountry: () => "BB",
      onEvent: (ev) => {
        alignedEvents.push(ev);
      },
    });
    const aligned = alignedHelper.evaluate({
      method: "GET",
      pathname: "/docs",
      host: "app.cognidao.org",
      headers: new Headers({ "x-real-ip": "198.51.100.2" }),
    });
    expect(aligned.action).toBe("pass");
    expect(alignedEvents.filter((ev) => ev.event === "geo.perimeter.access")).toHaveLength(0);

    const throwingHelper = createNextGeoProxyHelper({
      policy: TEST_POLICY,
      lookupCountry: () => "AA",
      onEvent: () => {
        throw new Error("logger down");
      },
    });
    expect(
      throwingHelper.evaluate({
        method: "GET",
        pathname: "/",
        host: "localhost",
        headers: new Headers({
          "x-forwarded-host": "evil.org",
          "x-real-ip": "198.51.100.2",
        }),
      }).action,
    ).toBe("pass");
  });

  it("keeps root entry free of node builtins and geoip-country imports", () => {
    const rootSrc = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8");
    for (const rel of ["../src/index.ts", "../src/types.ts", "../src/hosts.ts", "../src/headers.ts", "../src/policy.ts"]) {
      const text = readFileSync(resolve(__dirname, rel), "utf8");
      expect(text, rel).not.toMatch(/(?:from|import|require)\s*\(?["'](?:node:|geoip-country)/);
    }
    expect(rootSrc).not.toMatch(/from\s+["']\.\/(?:server|cloudflare|geoip|visitor-geo|proxy-helper)["']/);
  });
});
